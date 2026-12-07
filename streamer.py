import os
import re
import json
import atexit
import logging
import mimetypes
import subprocess
import threading
import time
import uuid
import shutil
import tempfile
from flask import Response, request, send_file
from config import THUMBNAILS_DIR, CACHE_DIR

logger = logging.getLogger(__name__)

STREAM_CHUNK_WINDOW = 10 * 1024 * 1024  # 10 MB window per HTTP 206 range response
STREAM_READ_BUF = 256 * 1024            # 256 KB read chunks for smooth low-latency streaming


def _terminate_proc(proc):
    """Terminate and reap an ffmpeg subprocess cleanly without leaving zombies."""
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=1.5)
                return
            except subprocess.TimeoutExpired:
                pass
            proc.kill()
        proc.wait(timeout=2)
    except Exception:
        pass


def _resolve_ffmpeg_input(file_path):
    """Resolve a movie file_path to either a local path or a Synology WebAPI download URL."""
    if not file_path:
        return None, False
    if os.path.exists(file_path):
        return file_path, False
    try:
        from nas_connector import nas_manager
        remote_url = nas_manager.get_webapi_download_url(file_path)
        if remote_url:
            return remote_url, True
    except Exception:
        pass
    return None, False

def sanitize_id(val):
    """Sanitize ID/filename token to prevent path traversal."""
    return re.sub(r'[^a-zA-Z0-9_-]', '', str(val or ''))

# Use local fast SSD temporary directory for HLS segments & preview frames
HLS_CACHE_DIR = os.path.join(tempfile.gettempdir(), "japan_hub_hls")
PREVIEW_CACHE_DIR = os.path.join(HLS_CACHE_DIR, "previews")
SUBTITLE_CACHE_DIR = os.path.join(CACHE_DIR, "subtitles")
os.makedirs(HLS_CACHE_DIR, exist_ok=True)
os.makedirs(PREVIEW_CACHE_DIR, exist_ok=True)
os.makedirs(SUBTITLE_CACHE_DIR, exist_ok=True)

# Limit concurrent FFmpeg jobs to prevent CPU/NAS saturation
thumb_semaphore = threading.Semaphore(2)
preview_semaphore = threading.Semaphore(3)

FALLBACK_SVG = """<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">
<rect width="480" height="270" fill="#13151f"/>
<circle cx="240" cy="120" r="28" fill="#1e2231"/>
<polygon points="233,108 233,132 253,120" fill="#64748b"/>
<text x="240" y="175" text-anchor="middle" fill="#475569" font-family="sans-serif" font-size="13" font-weight="600">NO PREVIEW AVAILABLE</text>
</svg>"""

def get_mime_type(file_path):
    ext = os.path.splitext(file_path)[1].lower()
    if ext == '.mp4':
        return 'video/mp4'
    elif ext == '.mkv':
        return 'video/x-matroska'
    elif ext == '.ts':
        return 'video/mp2t'
    elif ext == '.webm':
        return 'video/webm'
    mime, _ = mimetypes.guess_type(file_path)
    return mime or 'video/mp4'

def probe_video_duration(file_path):
    """Fast ffprobe duration lookup in seconds."""
    if not file_path or not os.path.exists(file_path):
        return 0.0
    try:
        cmd = [
            'ffprobe', '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            file_path
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
        val = float((res.stdout or '').strip())
        return val if val > 0 else 0.0
    except Exception:
        return 0.0

def _apply_stream_headers(resp, cache_control=None):
    resp.headers['Accept-Ranges'] = 'bytes'
    resp.headers['Access-Control-Allow-Origin'] = '*'
    resp.headers['Access-Control-Allow-Methods'] = 'GET, HEAD, OPTIONS'
    resp.headers['Access-Control-Allow-Headers'] = 'Range, Content-Range, Accept-Ranges'
    resp.headers['Access-Control-Expose-Headers'] = 'Content-Range, Accept-Ranges, Content-Length, ETag'
    resp.headers['X-Content-Type-Options'] = 'nosniff'
    resp.headers['X-Accel-Buffering'] = 'no'
    if cache_control:
        resp.headers['Cache-Control'] = cache_control
    return resp

def stream_video_range(file_path):
    """
    HTTP 206 Partial Content video streaming for smooth seeking.
    Caps open-ended and oversized ranges to STREAM_CHUNK_WINDOW (10 MB) so mobile and
    desktop browsers continuously fetch fresh chunks instead of stalling on long TCP streams.
    """
    if not file_path or not os.path.exists(file_path):
        return Response("File not found", status=404)
        
    st = os.stat(file_path)
    file_size = st.st_size
    etag = f'"{int(st.st_mtime)}-{file_size}"'
    mime_type = get_mime_type(file_path)
    
    range_header = request.headers.get('Range', None)
    if file_size <= 0:
        if range_header:
            return Response("Requested range not satisfiable", status=416, headers={
                'Content-Range': 'bytes */0',
                'Access-Control-Allow-Origin': '*'
            })
        return _apply_stream_headers(Response(b'', status=200, mimetype=mime_type))

    if not range_header:
        response = send_file(file_path, mimetype=mime_type, conditional=True)
        return _apply_stream_headers(response)

    match = re.search(r'bytes=(\d+)-(\d*)', range_header)
    if match:
        start = int(match.group(1))
        end = int(match.group(2)) if match.group(2) else file_size - 1
        if end < start:
            end = file_size - 1
    else:
        match_suf = re.search(r'bytes=-(\d+)', range_header)
        if match_suf:
            suf_len = int(match_suf.group(1))
            if suf_len <= 0:
                return Response("Requested range not satisfiable", status=416, headers={
                    'Content-Range': f'bytes */{file_size}',
                    'Access-Control-Allow-Origin': '*'
                })
            start = max(0, file_size - suf_len)
            end = file_size - 1
        else:
            response = send_file(file_path, mimetype=mime_type, conditional=True)
            return _apply_stream_headers(response)

    if start >= file_size or start < 0:
        return Response("Requested range not satisfiable", status=416, headers={
            'Content-Range': f'bytes */{file_size}',
            'Access-Control-Allow-Origin': '*'
        })
        
    if end - start + 1 > STREAM_CHUNK_WINDOW:
        end = start + STREAM_CHUNK_WINDOW - 1
    if end >= file_size:
        end = file_size - 1
        
    content_length = end - start + 1
    
    # Ultra-fast path for initial player probes (e.g. bytes=0-1 from Safari / Chrome)
    if content_length <= 4096:
        with open(file_path, 'rb') as f:
            f.seek(start)
            data = f.read(content_length)
        resp = Response(data, status=206, mimetype=mime_type)
        resp.headers['Content-Range'] = f'bytes {start}-{end}/{file_size}'
        resp.headers['Content-Length'] = str(len(data))
        resp.headers['ETag'] = etag
        return _apply_stream_headers(resp, cache_control='public, max-age=3600')

    state = {"fh": None}

    def _close_fh():
        fh = state.get("fh")
        if fh is not None:
            state["fh"] = None
            try:
                fh.close()
            except Exception:
                pass

    def generate():
        try:
            f = open(file_path, 'rb')
            state["fh"] = f
            f.seek(start)
            bytes_left = content_length
            while bytes_left > 0:
                read_amount = min(STREAM_READ_BUF, bytes_left)
                data = f.read(read_amount)
                if not data:
                    break
                bytes_left -= len(data)
                yield data
        except (GeneratorExit, BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return
        finally:
            _close_fh()
                
    response = Response(generate(), status=206, mimetype=mime_type, direct_passthrough=True)
    response.call_on_close(_close_fh)
    response.headers['Content-Range'] = f'bytes {start}-{end}/{file_size}'
    response.headers['Content-Length'] = str(content_length)
    response.headers['ETag'] = etag
    return _apply_stream_headers(response, cache_control='public, max-age=3600')

class HLSStreamManager:
    """
    Manages real-time on-the-fly HLS (HTTP Live Streaming) generation for MKV/TS/WMV/MP4 files.
    Supports both local NAS paths and remote Synology WebAPI URLs, instant time-offset seeking (-ss),
    unique per-session segment generation tokens (preventing browser HTTP cache poisoning),
    atomic segment writing (temp_file), background zombie reaping, and disk usage capping.
    """
    MAX_SESSIONS = 3
    IDLE_ACTIVE_TTL = 600               # 10 min idle before terminating active ffmpeg session
    IDLE_EXITED_TTL = 180               # 3 min idle before deleting finished HLS segment dir
    ORPHAN_DIR_TTL = 900                # 15 min before deleting untracked/stale dirs in /tmp
    MAX_HLS_DISK_BYTES = 4 * 1024 * 1024 * 1024  # 4 GB cap across HLS cache dirs

    def __init__(self):
        self.sessions = {}  # movie_id: { "proc", "last_active", "dir", "start_sec", "gen", "log_path" }
        self.lock = threading.Lock()
        self._stop_event = threading.Event()
        atexit.register(self.stop_all)
        self._reaper_thread = threading.Thread(target=self._reaper_loop, daemon=True, name="hls-reaper")
        self._reaper_thread.start()

    @staticmethod
    def _dir_size_and_mtime(path):
        total = 0
        newest = 0.0
        try:
            st = os.stat(path)
            newest = st.st_mtime
            with os.scandir(path) as it:
                for entry in it:
                    try:
                        est = entry.stat()
                        if est.st_mtime > newest:
                            newest = est.st_mtime
                        if entry.is_file(follow_symlinks=False):
                            total += est.st_size
                    except OSError:
                        continue
        except OSError:
            pass
        return total, newest

    @staticmethod
    def _read_ffmpeg_error_tail(log_path, max_bytes=600):
        if not log_path or not os.path.exists(log_path):
            return ""
        try:
            with open(log_path, "rb") as f:
                f.seek(0, os.SEEK_END)
                size = f.tell()
                f.seek(max(0, size - max_bytes))
                return f.read().decode("utf-8", errors="ignore").strip()
        except Exception:
            return ""

    def _reaper_loop(self):
        while not self._stop_event.wait(30.0):
            try:
                with self.lock:
                    self._cleanup_stale()
                self._cleanup_orphan_dirs()
            except Exception:
                pass

    def _cleanup_orphan_dirs(self):
        now = time.time()
        with self.lock:
            tracked = set(self.sessions.keys())
        try:
            with os.scandir(HLS_CACHE_DIR) as it:
                for entry in it:
                    if not entry.is_dir() or entry.name == "previews" or entry.name in tracked:
                        continue
                    _, newest = self._dir_size_and_mtime(entry.path)
                    if newest > 0 and (now - newest) > self.ORPHAN_DIR_TTL:
                        try:
                            shutil.rmtree(entry.path)
                        except Exception:
                            pass
        except OSError:
            pass

    def get_or_start_hls(self, movie_id, file_path, start_sec=0):
        safe_id = sanitize_id(movie_id)
        if not safe_id or not file_path:
            return None, None
        ffmpeg_input, is_remote = _resolve_ffmpeg_input(file_path)
        if not ffmpeg_input:
            return None, None
        try:
            start_sec = max(0, int(float(start_sec or 0)))
        except (ValueError, TypeError):
            start_sec = 0
        movie_hls_dir = os.path.join(HLS_CACHE_DIR, safe_id)
        m3u8_path = os.path.join(movie_hls_dir, "master.m3u8")
        first_seg = None
        log_path = os.path.join(movie_hls_dir, "ffmpeg.log")
        proc = None

        with self.lock:
            now = time.time()
            session = self.sessions.get(safe_id)
            if session:
                proc_alive = session["proc"].poll() is None
                same_start = abs(session.get("start_sec", 0) - start_sec) <= 2
                sess_gen = session.get("gen", "")
                sess_first_seg = os.path.join(movie_hls_dir, f"seg-{sess_gen}-0.ts") if sess_gen else os.path.join(movie_hls_dir, "seg-0.ts")
                if same_start and (os.path.exists(sess_first_seg) or proc_alive):
                    session["last_active"] = now
                    proc = session["proc"]
                    first_seg = sess_first_seg
                    log_path = session.get("log_path", log_path)
                else:
                    _terminate_proc(session["proc"])
                    self.sessions.pop(safe_id, None)

            if proc is None:
                self._cleanup_stale()
                if os.path.exists(movie_hls_dir):
                    try:
                        shutil.rmtree(movie_hls_dir)
                    except Exception:
                        pass
                os.makedirs(movie_hls_dir, exist_ok=True)

                gen = uuid.uuid4().hex[:8]
                first_seg = os.path.join(movie_hls_dir, f"seg-{gen}-0.ts")
                log_path = os.path.join(movie_hls_dir, "ffmpeg.log")

                ext = os.path.splitext(file_path)[1].lower()
                is_wmv = (ext == '.wmv')

                cmd = ['ffmpeg', '-y', '-loglevel', 'warning', '-nostats']
                if is_remote:
                    cmd.extend(['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5'])
                if start_sec > 0:
                    cmd.extend(['-ss', str(start_sec)])
                cmd.extend([
                    '-i', ffmpeg_input,
                    '-map', '0:v:0',
                    '-map', '0:a:0?'
                ])

                if is_wmv:
                    cmd.extend([
                        '-c:v', 'libx264',
                        '-preset', 'ultrafast',
                        '-crf', '23',
                        '-pix_fmt', 'yuv420p'
                    ])
                else:
                    cmd.extend(['-c:v', 'copy'])

                cmd.extend([
                    '-threads', '2',
                    '-c:a', 'aac',
                    '-b:a', '192k',
                    '-ac', '2',
                    '-hls_time', '4',
                    '-hls_list_size', '0',
                    '-hls_playlist_type', 'event',
                    '-hls_flags', 'temp_file+independent_segments',
                    '-hls_segment_filename', os.path.join(movie_hls_dir, f'seg-{gen}-%d.ts'),
                    '-f', 'hls',
                    m3u8_path
                ])

                stderr_fh = None
                try:
                    stderr_fh = open(log_path, 'wb')
                    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=stderr_fh)
                except Exception as e:
                    logger.warning(f"Failed to start HLS ffmpeg for {safe_id}: {e}")
                    return None, None
                finally:
                    if stderr_fh is not None:
                        try:
                            stderr_fh.close()
                        except Exception:
                            pass
                self.sessions[safe_id] = {
                    "proc": proc,
                    "last_active": now,
                    "dir": movie_hls_dir,
                    "start_sec": start_sec,
                    "gen": gen,
                    "log_path": log_path
                }

        # Poll for playlist/first segment OUTSIDE self.lock so other requests don't block
        poll_timeout = 15.0 if is_remote else 9.0
        t0 = time.time()
        while time.time() - t0 < poll_timeout:
            if os.path.exists(m3u8_path) and first_seg and os.path.exists(first_seg):
                break
            rc = proc.poll()
            if rc is not None:
                if rc != 0:
                    err_tail = self._read_ffmpeg_error_tail(log_path)
                    logger.warning(f"HLS ffmpeg exited early (rc={rc}) for {safe_id}: {err_tail}")
                break
            time.sleep(0.08)

        return m3u8_path, movie_hls_dir

    def wait_for_segment(self, movie_id, segment_name, timeout=8.0):
        safe_id = sanitize_id(movie_id)
        safe_seg = os.path.basename(str(segment_name or ''))
        if not safe_id or not safe_seg or not re.match(r'^[a-zA-Z0-9_.-]+$', safe_seg):
            return None
        self.touch(safe_id)
        movie_hls_dir = os.path.join(HLS_CACHE_DIR, safe_id)
        seg_path = os.path.join(movie_hls_dir, safe_seg)
        t0 = time.time()
        while time.time() - t0 < timeout:
            if os.path.exists(seg_path) and os.path.getsize(seg_path) > 0:
                return seg_path
            with self.lock:
                s = self.sessions.get(safe_id)
                if not s or s["proc"].poll() is not None:
                    break
            time.sleep(0.06)
        return seg_path if os.path.exists(seg_path) else None

    def touch(self, movie_id):
        safe_id = sanitize_id(movie_id)
        with self.lock:
            s = self.sessions.get(safe_id)
            if s:
                s["last_active"] = time.time()
                # Non-blocking poll reaps finished ffmpeg child immediately (prevents <defunct> zombies)
                s["proc"].poll()

    def stop_session(self, movie_id):
        safe_id = sanitize_id(movie_id)
        with self.lock:
            s = self.sessions.pop(safe_id, None)
            if s:
                _terminate_proc(s["proc"])
                try:
                    shutil.rmtree(s["dir"])
                except Exception:
                    pass

    def stop_all(self):
        self._stop_event.set()
        with self.lock:
            for s in list(self.sessions.values()):
                _terminate_proc(s["proc"])
            self.sessions.clear()

    def _cleanup_stale(self):
        now = time.time()
        to_del = []
        for mid, s in self.sessions.items():
            exited = s["proc"].poll() is not None
            idle_sec = now - s["last_active"]
            if idle_sec > self.IDLE_ACTIVE_TTL or (exited and idle_sec > self.IDLE_EXITED_TTL):
                _terminate_proc(s["proc"])
                try:
                    shutil.rmtree(s["dir"])
                except Exception:
                    pass
                to_del.append(mid)
        for mid in to_del:
            del self.sessions[mid]

        # Evict oldest sessions if exceeding MAX_SESSIONS to prevent runaway ffmpeg processes
        if len(self.sessions) >= self.MAX_SESSIONS:
            oldest = sorted(self.sessions.items(), key=lambda kv: kv[1]["last_active"])
            for mid, s in oldest[: len(self.sessions) - self.MAX_SESSIONS + 1]:
                _terminate_proc(s["proc"])
                try:
                    shutil.rmtree(s["dir"])
                except Exception:
                    pass
                self.sessions.pop(mid, None)

        # Enforce total /tmp HLS disk budget by evicting oldest sessions when multiple exist
        if len(self.sessions) > 1:
            sizes = {}
            total_bytes = 0
            for mid, s in self.sessions.items():
                sz, _ = self._dir_size_and_mtime(s["dir"])
                sizes[mid] = sz
                total_bytes += sz
            if total_bytes > self.MAX_HLS_DISK_BYTES:
                oldest = sorted(self.sessions.items(), key=lambda kv: kv[1]["last_active"])
                for mid, s in oldest[:-1]:
                    if total_bytes <= self.MAX_HLS_DISK_BYTES:
                        break
                    _terminate_proc(s["proc"])
                    try:
                        shutil.rmtree(s["dir"])
                    except Exception:
                        pass
                    self.sessions.pop(mid, None)
                    total_bytes -= sizes.get(mid, 0)

hls_manager = HLSStreamManager()

def stream_remux_mp4(file_path, start_time="00:00:00"):
    """
    On-the-fly fast remuxing into fragmented MP4 for Safari / iOS / MKV audio fix.
    Supports both local NAS paths and remote Synology WebAPI URLs.
    """
    ffmpeg_input, is_remote = _resolve_ffmpeg_input(file_path)
    if not ffmpeg_input:
        return Response("File not found", status=404)
    start_str = str(start_time or "00:00:00").strip()
    if not re.match(r'^(\d{1,2}:\d{2}:\d{2}(\.\d+)?|\d+(\.\d+)?)$', start_str):
        start_str = "00:00:00"
    ext = os.path.splitext(file_path)[1].lower()
    vcodec = ['libx264', '-preset', 'ultrafast', '-crf', '23'] if ext == '.wmv' else ['copy']
    cmd = ['ffmpeg', '-loglevel', 'warning', '-nostats']
    if is_remote:
        cmd.extend(['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5'])
    cmd.extend([
        '-ss', start_str,
        '-i', ffmpeg_input,
        '-map', '0:v:0',
        '-map', '0:a:0?',
        '-threads', '2',
        '-c:v', *vcodec,
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ac', '2',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-f', 'mp4',
        'pipe:1'
    ])
    try:
        process = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except Exception as e:
        logger.warning(f"Failed to start remux ffmpeg: {e}")
        return Response("Transcoder unavailable", status=503)

    cleaned = {"done": False}

    def _cleanup():
        if not cleaned["done"]:
            cleaned["done"] = True
            try:
                if process.stdout:
                    process.stdout.close()
            except Exception:
                pass
            _terminate_proc(process)
    
    def generate():
        try:
            while True:
                chunk = process.stdout.read(64 * 1024)
                if not chunk:
                    break
                yield chunk
        except (GeneratorExit, BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return
        finally:
            _cleanup()
            
    resp = Response(generate(), mimetype='video/mp4', direct_passthrough=True)
    resp.call_on_close(_cleanup)
    return _apply_stream_headers(resp, cache_control='no-cache')

def extract_preview_frame(movie_id, file_path, timestamp_sec):
    """
    Fast keyframe thumbnail extraction for YouTube-style timeline hover scrub preview.
    Uses 5-second buckets and local SSD cache for instant repeat hovers.
    """
    safe_id = sanitize_id(movie_id)
    if not safe_id or not file_path or not os.path.exists(file_path):
        return None
    try:
        bucket = max(0, (int(float(timestamp_sec or 0)) // 5) * 5)
    except (ValueError, TypeError):
        bucket = 0
    cached_preview = os.path.join(PREVIEW_CACHE_DIR, f"{safe_id}_{bucket}.jpg")
    if os.path.exists(cached_preview) and os.path.getsize(cached_preview) > 200:
        return cached_preview

    acquired = preview_semaphore.acquire(timeout=2.5)
    if not acquired:
        return None
    tmp_preview = os.path.join(PREVIEW_CACHE_DIR, f"{safe_id}_{bucket}.{threading.get_ident()}.tmp.jpg")
    try:
        if os.path.exists(cached_preview) and os.path.getsize(cached_preview) > 200:
            return cached_preview
        cmd = [
            'ffmpeg',
            '-ss', str(bucket),
            '-i', file_path,
            '-map', '0:v:0',
            '-frames:v', '1',
            '-vf', 'scale=240:-1',
            '-q:v', '5',
            '-y', tmp_preview
        ]
        subprocess.run(cmd, capture_output=True, timeout=5)
        if os.path.exists(tmp_preview) and os.path.getsize(tmp_preview) > 200:
            os.replace(tmp_preview, cached_preview)
            return cached_preview
    except Exception:
        pass
    finally:
        if os.path.exists(tmp_preview):
            try:
                os.remove(tmp_preview)
            except OSError:
                pass
        preview_semaphore.release()
    return None

def serve_cached_image(img_path, mimetype, max_age=3600):
    """Serve image with ETag validation so updated posters reflect immediately."""
    stat = os.stat(img_path)
    etag = f'"{int(stat.st_mtime)}-{stat.st_size}"'
    client_etag = request.headers.get('If-None-Match')
    if client_etag == etag:
        resp = Response(status=304)
        resp.headers['ETag'] = etag
        resp.headers['Cache-Control'] = f'public, max-age={max_age}'
        return resp

    resp = send_file(img_path, mimetype=mimetype)
    resp.headers['Cache-Control'] = f'public, max-age={max_age}'
    resp.headers['ETag'] = etag
    resp.headers['Access-Control-Allow-Origin'] = '*'
    return resp

def get_or_generate_thumbnail(movie_id, file_path, poster_path=None):
    """
    Return existing cover image (local or fetched from Synology WebAPI) or generate
    thumbnail from video with ffmpeg (local or remote NAS WebAPI URL).
    """
    if poster_path and os.path.exists(poster_path):
        ext = os.path.splitext(poster_path)[1].lower()
        mime = 'image/jpeg' if ext in ['.jpg', '.jpeg'] else ('image/webp' if ext == '.webp' else 'image/png')
        return serve_cached_image(poster_path, mime)
        
    safe_id = sanitize_id(movie_id)
    cached_thumb = os.path.join(THUMBNAILS_DIR, f"{safe_id}.jpg")
    if os.path.exists(cached_thumb) and os.path.getsize(cached_thumb) > 500:
        return serve_cached_image(cached_thumb, 'image/jpeg')

    # Remote VPS mode: fetch recorded poster_path from Synology NAS WebAPI and cache locally
    if poster_path and not os.path.exists(poster_path) and safe_id:
        try:
            from nas_connector import nas_manager
            raw_img = nas_manager.fetch_file_bytes_webapi(poster_path, max_bytes=8 * 1024 * 1024)
            if raw_img and len(raw_img) > 500:
                tmp_p = os.path.join(THUMBNAILS_DIR, f"{safe_id}.{threading.get_ident()}.dl.tmp")
                try:
                    with open(tmp_p, 'wb') as f:
                        f.write(raw_img)
                    os.replace(tmp_p, cached_thumb)
                finally:
                    if os.path.exists(tmp_p):
                        try: os.remove(tmp_p)
                        except OSError: pass
                ext = os.path.splitext(poster_path)[1].lower()
                mime = 'image/jpeg' if ext in ['.jpg', '.jpeg'] else ('image/webp' if ext == '.webp' else 'image/png')
                return serve_cached_image(cached_thumb, mime)
        except Exception:
            pass

    # Generate thumbnail frame via ffmpeg (local file or remote Synology WebAPI URL)
    ffmpeg_input = None
    is_remote_url = False
    if file_path and os.path.exists(file_path):
        ffmpeg_input = file_path
    elif file_path and safe_id:
        try:
            from nas_connector import nas_manager
            remote_url = nas_manager.get_webapi_download_url(file_path)
            if remote_url:
                ffmpeg_input = remote_url
                is_remote_url = True
        except Exception:
            pass

    if ffmpeg_input:
        acquired = thumb_semaphore.acquire(timeout=3.0)
        if acquired:
            tmp_thumb = os.path.join(THUMBNAILS_DIR, f"{safe_id}.{threading.get_ident()}.tmp.jpg")
            try:
                if os.path.exists(cached_thumb) and os.path.getsize(cached_thumb) > 500:
                    return serve_cached_image(cached_thumb, 'image/jpeg')
                cmd = ['ffmpeg', '-ss', '00:02:30']
                if is_remote_url:
                    cmd += ['-reconnect', '1', '-reconnect_streamed', '1']
                cmd += [
                    '-i', ffmpeg_input,
                    '-map', '0:v:0',
                    '-vframes', '1',
                    '-q:v', '3',
                    '-vf', 'scale=640:-1',
                    '-y', tmp_thumb
                ]
                subprocess.run(cmd, capture_output=True, timeout=18 if is_remote_url else 8)
                if os.path.exists(tmp_thumb) and os.path.getsize(tmp_thumb) > 500:
                    os.replace(tmp_thumb, cached_thumb)
                    return serve_cached_image(cached_thumb, 'image/jpeg')
            except Exception:
                pass
            finally:
                if os.path.exists(tmp_thumb):
                    try: os.remove(tmp_thumb)
                    except OSError: pass
                thumb_semaphore.release()
            
    resp = Response(FALLBACK_SVG, mimetype='image/svg+xml')
    resp.headers['Cache-Control'] = 'no-cache, must-revalidate'
    resp.headers['Access-Control-Allow-Origin'] = '*'
    return resp

def capture_frame_to_thumbnail(movie_id, file_path, timestamp_sec=120):
    """
    Capture a specific timestamp from the video and save as its thumbnail/poster.
    """
    safe_id = sanitize_id(movie_id)
    if not safe_id:
        return False, "Invalid movie ID"
    if not file_path or not os.path.exists(file_path):
        return False, "ไม่พบไฟล์วิดีโอต้นฉบับบน NAS"
    try:
        timestamp_sec = max(0.0, float(timestamp_sec or 0))
    except (ValueError, TypeError):
        timestamp_sec = 120.0
    cached_thumb = os.path.join(THUMBNAILS_DIR, f"{safe_id}.jpg")
    tmp_thumb = os.path.join(THUMBNAILS_DIR, f"{safe_id}.{threading.get_ident()}.cap.tmp.jpg")
    try:
        hh = int(timestamp_sec // 3600)
        mm = int((timestamp_sec % 3600) // 60)
        ss = int(timestamp_sec % 60)
        ts_str = f"{hh:02d}:{mm:02d}:{ss:02d}"
        cmd = [
            'ffmpeg',
            '-ss', ts_str,
            '-i', file_path,
            '-map', '0:v:0',
            '-vframes', '1',
            '-q:v', '2',
            '-vf', 'scale=800:-1',
            '-y', tmp_thumb
        ]
        subprocess.run(cmd, capture_output=True, timeout=12)
        if os.path.exists(tmp_thumb) and os.path.getsize(tmp_thumb) > 500:
            os.replace(tmp_thumb, cached_thumb)
            return True, cached_thumb
        return False, "ไม่สามารถดึงภาพจากเวลานี้ได้"
    except Exception as e:
        return False, str(e)
    finally:
        if os.path.exists(tmp_thumb):
            try:
                os.remove(tmp_thumb)
            except OSError:
                pass

def convert_srt_bytes_to_vtt(raw_bytes, ext='.srt'):
    if not raw_bytes:
        return "WEBVTT\n\n"
    try:
        content = None
        for enc in ['utf-8-sig', 'utf-8', 'tis-620', 'cp874', 'cp1252']:
            try:
                content = raw_bytes.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if content is None:
            content = raw_bytes.decode('utf-8', errors='ignore')

        content = content.replace('\r\n', '\n').replace('\r', '\n')
        ext = (ext or '.srt').lower()
        if ext in ['.ass', '.ssa']:
            cues = ["WEBVTT\n"]
            for line in content.splitlines():
                if line.startswith("Dialogue:"):
                    parts = line.split(",", 9)
                    if len(parts) >= 10:
                        start_t = parts[1].strip()
                        end_t = parts[2].strip()
                        def _fmt_ass(t):
                            m = re.match(r'(\d+):(\d{2}):(\d{2})\.(\d{2})', t)
                            if not m: return "00:00:00.000"
                            return f"{int(m.group(1)):02d}:{m.group(2)}:{m.group(3)}.{m.group(4)}0"
                        txt = re.sub(r'\{[^}]*\}', '', parts[9]).replace('\\N', '\n').replace('\\n', '\n').strip()
                        if txt:
                            cues.append(f"{_fmt_ass(start_t)} --> {_fmt_ass(end_t)}\n{txt}\n")
            return "\n".join(cues)

        if content.lstrip().startswith("WEBVTT"):
            return content
        # Normalize SRT timestamps (supports 1 or 2 digit hours and comma/dot ms)
        def _norm_ts(m):
            hh = int(m.group(1))
            mm = m.group(2)
            ss = m.group(3)
            ms = m.group(4).ljust(3, '0')[:3]
            return f"{hh:02d}:{mm}:{ss}.{ms}"
        body = re.sub(r'(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})', _norm_ts, content)
        return "WEBVTT\n\n" + body
    except Exception:
        return "WEBVTT\n\n"

def convert_srt_to_vtt(srt_path):
    if not srt_path or not os.path.exists(srt_path):
        return "WEBVTT\n\n"
    try:
        with open(srt_path, 'rb') as f:
            raw = f.read()
        return convert_srt_bytes_to_vtt(raw, os.path.splitext(srt_path)[1].lower())
    except Exception:
        return "WEBVTT\n\n"

def extract_embedded_subtitle_vtt(movie_id, file_path):
    """Extract embedded subtitle stream (ASS/SRT/VTT) from MKV/MP4 into WebVTT and cache it."""
    safe_id = sanitize_id(movie_id)
    if not safe_id:
        return "WEBVTT\n\n"
    cached_vtt = os.path.join(SUBTITLE_CACHE_DIR, f"{safe_id}.vtt")
    if os.path.exists(cached_vtt):
        try:
            if os.path.getsize(cached_vtt) > 50:
                with open(cached_vtt, 'r', encoding='utf-8', errors='ignore') as f:
                    return f.read()
            else:
                try: os.remove(cached_vtt)
                except OSError: pass
        except Exception:
            pass

    if not file_path:
        return "WEBVTT\n\n"

    ffmpeg_input = file_path
    is_remote_url = False
    if not os.path.exists(file_path):
        try:
            from nas_connector import nas_manager
            remote_url = nas_manager.get_webapi_download_url(file_path)
            if not remote_url:
                return "WEBVTT\n\n"
            ffmpeg_input = remote_url
            is_remote_url = True
        except Exception:
            return "WEBVTT\n\n"

    temp_vtt = f"{cached_vtt}.{threading.get_ident()}.tmp.vtt"
    try:
        # First probe for specific subtitle stream (prefer 'tha' language if labeled)
        map_target = '0:s:0'
        try:
            probe_cmd = ['ffprobe', '-v', 'error', '-show_entries', 'stream=index:stream_tags=language', '-select_streams', 's', '-of', 'json', ffmpeg_input]
            res = subprocess.run(probe_cmd, capture_output=True, text=True, timeout=15 if is_remote_url else 8)
            if res.returncode == 0:
                data = json.loads(res.stdout)
                streams = data.get('streams', [])
                for idx, s in enumerate(streams):
                    lang = (s.get('tags', {}).get('language') or '').lower()
                    if lang in ['tha', 'th', 'thai']:
                        map_target = f"0:s:{idx}"
                        break
        except Exception:
            pass

        cmd = [
            'ffmpeg', '-y',
            '-i', ffmpeg_input,
            '-vn', '-an', '-dn',
            '-map', map_target,
            '-c:s', 'webvtt',
            '-f', 'webvtt',
            temp_vtt
        ]
        subprocess.run(cmd, capture_output=True, timeout=120 if is_remote_url else 60)
        if os.path.exists(temp_vtt) and os.path.getsize(temp_vtt) > 50:
            if os.path.exists(cached_vtt):
                try: os.remove(cached_vtt)
                except OSError: pass
            os.replace(temp_vtt, cached_vtt)
            with open(cached_vtt, 'r', encoding='utf-8', errors='ignore') as f:
                return f.read()
    except Exception as e:
        logger.warning(f"Failed to extract embedded subtitle for {movie_id}: {e}")
    finally:
        if os.path.exists(temp_vtt):
            try: os.remove(temp_vtt)
            except OSError: pass

    return "WEBVTT\n\n"
