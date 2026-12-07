import os
import re
import time
import shutil
import hashlib
import threading
import http.client
import urllib.request
import urllib.parse
import urllib.error
import json
import ssl
from database import get_setting, set_setting
from config import NAS_MEDIA_PATH, NAS_MEDIA_PATH_UNC

_VALID_MODES = {"auto", "local", "synology_api"}
_VALID_PROTOCOLS = {"http", "https"}
_MASKED_SECRET = "••••••••"
_WEBAPI_STREAM_WINDOW = 6 * 1024 * 1024   # 6 MB HTTP 206 window for fast mobile turnaround & low timeout risk


def _is_masked_or_empty(val):
    s = str(val or "").strip()
    return (not s) or (set(s) <= {"•", "*"})


def _make_ssl_context():
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


class SynologyNASManager:
    r"""
    Handles multi-mode connection to Synology NAS:
    1. Local / SMB Mounted FileSystem (Windows Z:\, UNC \\192.168.0.19\..., or Linux /mnt/...)
    2. Synology DSM WebAPI (SYNO.API.Auth, SYNO.FileStation.List, SYNO.FileStation.Download)
    """
    def __init__(self):
        self._sid = None
        self._last_login = 0
        self._lock = threading.Lock()

    def get_config(self):
        try:
            port_val = int(get_setting("nas_port", "5000") or 5000)
            if not (1 <= port_val <= 65535):
                port_val = 5000
        except (ValueError, TypeError):
            port_val = 5000
        proto = (get_setting("nas_protocol", "http") or "http").strip().lower()
        if proto not in _VALID_PROTOCOLS:
            proto = "http"
        mode = (get_setting("nas_mode", "auto") or "auto").strip().lower()
        if mode not in _VALID_MODES:
            mode = "auto"
        return {
            "nas_mode": mode,
            "nas_host": (get_setting("nas_host", "192.168.0.19") or "192.168.0.19").strip(),
            "nas_port": port_val,
            "nas_protocol": proto,
            "nas_username": get_setting("nas_username", ""),
            "nas_password": get_setting("nas_password", ""),
            "nas_device_id": get_setting("nas_device_id", ""),
            "nas_share_path": get_setting("nas_share_path", "/Share File/Bittorrent/Movie/Japan"),
            "nas_local_path": get_setting("nas_local_path", NAS_MEDIA_PATH),
            "nas_unc_path": get_setting("nas_unc_path", NAS_MEDIA_PATH_UNC),
            "auto_scan_startup": get_setting("auto_scan_startup", "1") == "1",
        }

    def get_safe_config(self):
        cfg = self.get_config()
        has_password = bool(cfg.get("nas_password"))
        has_device_id = bool(cfg.get("nas_device_id"))
        safe = dict(cfg)
        safe["nas_password"] = _MASKED_SECRET if has_password else ""
        safe["nas_device_id"] = _MASKED_SECRET if has_device_id else ""
        safe["has_password"] = has_password
        safe["has_device_id"] = has_device_id
        return safe

    def save_config(self, data):
        if not isinstance(data, dict):
            return
        keys = [
            "nas_mode", "nas_host", "nas_port", "nas_protocol",
            "nas_username", "nas_password", "nas_device_id", "nas_share_path",
            "nas_local_path", "nas_unc_path", "auto_scan_startup"
        ]
        for k in keys:
            if k not in data:
                continue
            if k in ("nas_password", "nas_device_id") and _is_masked_or_empty(data[k]):
                continue
            if k == "auto_scan_startup":
                val = "1" if data[k] else "0"
            elif k == "nas_protocol":
                p = str(data[k]).strip().lower()
                val = p if p in _VALID_PROTOCOLS else "http"
            elif k == "nas_mode":
                m = str(data[k]).strip().lower()
                val = m if m in _VALID_MODES else "auto"
            elif k == "nas_port":
                try:
                    p_int = int(data[k])
                    val = str(p_int if 1 <= p_int <= 65535 else 5000)
                except (ValueError, TypeError):
                    val = "5000"
            elif k == "nas_host":
                val = str(data[k]).strip().replace("http://", "").replace("https://", "").split("/")[0]
            else:
                val = str(data[k]).strip()
            set_setting(k, val)
        with self._lock:
            self._sid = None
            self._last_login = 0

    def get_base_url(self, cfg=None):
        if not cfg:
            cfg = self.get_config()
        proto = cfg['nas_protocol']
        port = int(cfg['nas_port'] or (443 if proto == 'https' else 80))
        if (proto == 'https' and port == 443) or (proto == 'http' and port == 80):
            return f"{proto}://{cfg['nas_host']}"
        return f"{proto}://{cfg['nas_host']}:{port}"

    def get_active_local_path(self, cfg=None):
        if not cfg:
            cfg = self.get_config()
        local_p = cfg.get("nas_local_path", NAS_MEDIA_PATH)
        unc_p = cfg.get("nas_unc_path", NAS_MEDIA_PATH_UNC)
        if local_p and os.path.exists(local_p):
            return local_p
        if unc_p and os.path.exists(unc_p):
            return unc_p
        return local_p

    def get_storage_usage(self):
        """
        Get total, used, and free disk space on the mounted NAS volume.
        """
        cfg = self.get_config()
        path = self.get_active_local_path(cfg)
        if path and os.path.exists(path):
            try:
                total, used, free = shutil.disk_usage(path)
                return {
                    "available": True,
                    "path": path,
                    "total_bytes": total,
                    "used_bytes": used,
                    "free_bytes": free,
                    "total_tb": round(total / (1024 ** 4), 2),
                    "used_tb": round(used / (1024 ** 4), 2),
                    "free_tb": round(free / (1024 ** 4), 2),
                    "percent_used": round((used / total) * 100, 1) if total > 0 else 0
                }
            except Exception:
                pass
        return {
            "available": False,
            "path": path,
            "total_tb": 0,
            "used_tb": 0,
            "free_tb": 0,
            "percent_used": 0
        }

    def check_status(self):
        cfg = self.get_config()
        base_url = self.get_base_url(cfg)

        # 1. Check HTTP/HTTPS DSM reachability
        http_online = False
        ping_ms = 0
        dsm_info = None
        start_time = time.time()
        ctx = _make_ssl_context()
        try:
            api_url = f"{base_url}/webapi/query.cgi?api=SYNO.API.Info&version=1&method=query&query=SYNO.API.Auth,SYNO.FileStation."
            req = urllib.request.Request(api_url, headers={'User-Agent': 'SynologyCinemaHub/2.0'})
            with urllib.request.urlopen(req, timeout=2.5, context=ctx) as resp:
                http_online = (resp.status in (200, 301, 302))
                ping_ms = round((time.time() - start_time) * 1000, 1)
                raw = resp.read().decode('utf-8', errors='ignore')
                data = json.loads(raw)
                if data.get("success"):
                    dsm_info = "Synology WebAPI Ready"
        except Exception:
            # Fallback to root check
            try:
                req = urllib.request.Request(base_url, headers={'User-Agent': 'Mozilla/5.0'})
                with urllib.request.urlopen(req, timeout=2, context=ctx) as resp:
                    http_online = (resp.status in (200, 301, 302))
                    ping_ms = round((time.time() - start_time) * 1000, 1)
            except Exception:
                http_online = False

        # 2. Check SMB / Local filesystem mount
        active_path = self.get_active_local_path(cfg)
        smb_online = bool(active_path and os.path.exists(active_path))

        # 3. Storage usage
        storage = self.get_storage_usage()

        return {
            "status": "online" if (http_online or smb_online) else "offline",
            "nas_mode": cfg["nas_mode"],
            "synology_url": base_url,
            "nas_host": cfg["nas_host"],
            "nas_port": cfg["nas_port"],
            "http_connected": http_online,
            "webapi_ready": bool(dsm_info),
            "smb_connected": smb_online,
            "ping_ms": ping_ms,
            "media_path": active_path,
            "share_path": cfg["nas_share_path"],
            "has_credentials": bool(cfg["nas_username"] and cfg["nas_password"]),
            "has_device_id": bool(cfg.get("nas_device_id")),
            "storage": storage
        }

    def _api_request(self, cgi_path, params, cfg=None):
        if not cfg:
            cfg = self.get_config()
        base_url = self.get_base_url(cfg)
        query_string = urllib.parse.urlencode(params)
        url = f"{base_url}/webapi/{cgi_path}?{query_string}"
        req = urllib.request.Request(url, headers={'User-Agent': 'SynologyCinemaHub/2.0'})
        with urllib.request.urlopen(req, timeout=8, context=_make_ssl_context()) as resp:
            return json.loads(resp.read().decode('utf-8', errors='ignore'))

    def login_webapi(self, custom_cfg=None, otp_code=None):
        """
        Authenticate against Synology DSM WebAPI (SYNO.API.Auth).
        Supports DSM 6/7 (entry.cgi & auth.cgi) and 2FA OTP / persistent device_id token.
        """
        cfg = custom_cfg or self.get_config()
        if not cfg.get("nas_username") or not cfg.get("nas_password"):
            return {"success": False, "error": "กรุณาระบุ Username และ Password ของ Synology DSM"}

        otp_required = False
        try:
            attempts = [
                ("entry.cgi", "6"),
                ("entry.cgi", "7"),
                ("auth.cgi", "6"),
                ("auth.cgi", "3"),
                ("auth.cgi", "2"),
            ]
            for cgi_path, ver in attempts:
                try:
                    params = {
                        "api": "SYNO.API.Auth",
                        "version": ver,
                        "method": "login",
                        "account": cfg["nas_username"],
                        "passwd": cfg["nas_password"],
                        "session": "FileStation",
                        "format": "sid"
                    }
                    if otp_code:
                        params["otp_code"] = str(otp_code).strip()
                        params["enable_device_token"] = "yes"
                        params["device_name"] = "SynologyCinemaHub"
                    elif cfg.get("nas_device_id"):
                        params["device_id"] = cfg["nas_device_id"]
                        params["device_name"] = "SynologyCinemaHub"

                    res = self._api_request(cgi_path, params, cfg)
                    if res.get("success") and "data" in res and "sid" in res["data"]:
                        sid = res["data"]["sid"]
                        did = res["data"].get("did")
                        if did:
                            set_setting("nas_device_id", did)
                        with self._lock:
                            self._sid = sid
                            self._last_login = time.time()
                        return {"success": True, "sid": sid, "did": did, "version": ver}
                    err_code = (res.get("error") or {}).get("code")
                    if err_code == 403:
                        otp_required = True
                        break
                except Exception:
                    continue

            if otp_required:
                return {
                    "success": False,
                    "otp_required": True,
                    "error": "บัญชี Synology เปิดใช้งาน 2FA (OTP) กรุณากรอกรหัส OTP 6 หลัก 1 ครั้งเพื่อรับ Device Token ถาวร หรือใช้บัญชีที่ไม่ได้เปิด 2FA"
                }
            return {"success": False, "error": "การยืนยันตัวตนล้มเหลว กรุณาตรวจสอบ Username/Password หรือสิทธิ์การใช้ File Station"}
        except Exception as e:
            return {"success": False, "error": f"ไม่สามารถเชื่อมต่อ WebAPI ได้: {str(e)}"}

    def get_valid_sid(self, cfg=None):
        """Return cached Synology SID (valid ~20 min) or login transparently."""
        now = time.time()
        with self._lock:
            if self._sid and (now - self._last_login) < 1200:
                return self._sid
        auth = self.login_webapi(cfg)
        if auth.get("success"):
            return auth["sid"]
        return None

    def local_to_syno_path(self, file_path, cfg=None):
        """Map Windows/UNC/local movie path to Synology FileStation share path."""
        if not file_path:
            return None
        if not cfg:
            cfg = self.get_config()
        norm = str(file_path).replace("\\", "/")
        if norm.startswith("/") and not norm.startswith("//"):
            return norm
        share_root = (cfg.get("nas_share_path") or "/Share File/Bittorrent/Movie/Japan").rstrip("/")
        candidates = [
            (cfg.get("nas_local_path") or "").replace("\\", "/").rstrip("/"),
            (cfg.get("nas_unc_path") or "").replace("\\", "/").rstrip("/"),
            NAS_MEDIA_PATH.replace("\\", "/").rstrip("/"),
            NAS_MEDIA_PATH_UNC.replace("\\", "/").rstrip("/"),
        ]
        norm_lower = norm.lower()
        for prefix in candidates:
            if not prefix:
                continue
            prefix_lower = prefix.lower()
            if norm_lower == prefix_lower or norm_lower.startswith(prefix_lower + "/"):
                rel = norm[len(prefix):].lstrip("/")
                return f"{share_root}/{rel}" if rel else share_root
        return None

    def _invalidate_sid(self):
        with self._lock:
            self._sid = None
            self._last_login = 0

    @staticmethod
    def _build_capped_range(range_header, file_size=None, window=_WEBAPI_STREAM_WINDOW):
        """
        Parse client Range header and cap open-ended or oversized ranges to `window` bytes.
        Returns (effective_range_str, error_416_total_or_None).
        """
        try:
            total = int(file_size) if file_size is not None and int(file_size) > 0 else None
        except (ValueError, TypeError):
            total = None

        if not range_header:
            end = min(total - 1, window - 1) if total else (window - 1)
            return f"bytes=0-{end}", None

        m = re.search(r'bytes=(\d+)-(\d*)', range_header)
        if m:
            start = int(m.group(1))
            if total is not None and start >= total:
                return None, total
            req_end = int(m.group(2)) if m.group(2) else None
            if req_end is not None and req_end < start:
                req_end = None
            max_end = start + window - 1
            end = min(req_end, max_end) if req_end is not None else max_end
            if total is not None and end >= total:
                end = total - 1
            return f"bytes={start}-{end}", None

        # Suffix range: bytes=-N
        m_suf = re.search(r'bytes=-(\d+)', range_header)
        if m_suf and total is not None:
            suf_len = int(m_suf.group(1))
            if suf_len <= 0:
                return None, total
            start = max(0, total - suf_len)
            end = min(total - 1, start + window - 1)
            return f"bytes={start}-{end}", None

        end = min(total - 1, window - 1) if total else (window - 1)
        return f"bytes=0-{end}", None

    def stream_file_webapi(self, file_path, range_header=None, as_attachment=False, download_name=None, file_size=None):
        """Proxy-stream a media file directly from Synology NAS via SYNO.FileStation.Download (HTTP 206 supported)."""
        import mimetypes
        from flask import Response
        cfg = self.get_config()
        syno_path = self.local_to_syno_path(file_path, cfg)
        if not syno_path:
            return Response("Cannot map NAS path", status=404)

        effective_range = range_header
        if not as_attachment:
            effective_range, err_total = self._build_capped_range(range_header, file_size=file_size)
            if err_total is not None:
                return Response(
                    "Requested range not satisfiable",
                    status=416,
                    headers={
                        "Content-Range": f"bytes */{err_total}",
                        "Access-Control-Allow-Origin": "*",
                    },
                )

        base_url = self.get_base_url(cfg)
        upstream = None
        last_err = None

        for attempt in range(2):
            sid = self.get_valid_sid(cfg)
            if not sid:
                return Response("Synology NAS WebAPI authentication required (check NAS credentials/2FA in Admin)", status=502)

            qs = urllib.parse.urlencode({
                "api": "SYNO.FileStation.Download",
                "version": "2",
                "method": "download",
                "path": json.dumps([syno_path]),
                "mode": "download" if as_attachment else "open",
                "_sid": sid
            })
            url = f"{base_url}/webapi/entry.cgi?{qs}"
            headers = {"User-Agent": "SynologyCinemaHub/2.0"}
            if effective_range:
                headers["Range"] = effective_range

            req = urllib.request.Request(url, headers=headers)
            try:
                candidate = urllib.request.urlopen(req, timeout=30, context=_make_ssl_context())
            except urllib.error.HTTPError as e:
                last_err = e
                if e.code in (401, 403) and attempt == 0:
                    self._invalidate_sid()
                    continue
                if e.code == 416:
                    cr = e.headers.get("Content-Range") if e.headers else None
                    hdrs = {"Access-Control-Allow-Origin": "*"}
                    if cr:
                        hdrs["Content-Range"] = cr
                    return Response("Requested range not satisfiable", status=416, headers=hdrs)
                if e.code in (401, 403):
                    self._invalidate_sid()
                return Response(f"NAS WebAPI stream error: {e}", status=502)
            except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as e:
                last_err = e
                if attempt == 0:
                    time.sleep(0.3)
                    continue
                return Response(f"NAS WebAPI stream error: {e}", status=502)
            except Exception as e:
                return Response(f"NAS WebAPI stream error: {e}", status=502)

            upstream_ct = (candidate.headers.get("Content-Type") or "").lower()
            if "application/json" in upstream_ct:
                # Synology returns HTTP 200 + application/json when _sid expires or file errors
                try:
                    candidate.read(4096)
                except Exception:
                    pass
                try:
                    candidate.close()
                except Exception:
                    pass
                if attempt == 0:
                    self._invalidate_sid()
                    continue
                return Response("NAS WebAPI returned JSON error instead of media stream", status=502)

            upstream = candidate
            break

        if upstream is None:
            return Response(f"NAS WebAPI stream error: {last_err}", status=502)

        status_code = upstream.status
        mime, _ = mimetypes.guess_type(syno_path)
        if not mime:
            mime = upstream.headers.get("Content-Type") or "application/octet-stream"

        resp_headers = {
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-cache" if as_attachment else "private, max-age=3600",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "Range, Content-Range, Accept-Ranges",
            "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, ETag",
            "X-Content-Type-Options": "nosniff",
            "X-Accel-Buffering": "no",
        }
        if upstream.headers.get("Content-Length"):
            resp_headers["Content-Length"] = upstream.headers.get("Content-Length")
        content_range_hdr = upstream.headers.get("Content-Range")
        if content_range_hdr:
            resp_headers["Content-Range"] = content_range_hdr
        if not as_attachment:
            etag_size = file_size
            if not etag_size and content_range_hdr and "/" in content_range_hdr:
                etag_size = content_range_hdr.rsplit("/", 1)[-1].strip()
            etag_key = f"{syno_path}:{etag_size or ''}".encode("utf-8", errors="ignore")
            resp_headers["ETag"] = f'"{hashlib.md5(etag_key).hexdigest()}"'
        if as_attachment:
            fname = download_name or os.path.basename(syno_path)
            resp_headers["Content-Disposition"] = f'attachment; filename="{urllib.parse.quote(fname)}"'

        closed = {"done": False}

        def _close_upstream():
            if not closed["done"]:
                closed["done"] = True
                try:
                    upstream.close()
                except Exception:
                    pass

        def generate():
            try:
                while True:
                    chunk = upstream.read(262144)
                    if not chunk:
                        break
                    yield chunk
            except (GeneratorExit, BrokenPipeError, ConnectionResetError, ConnectionAbortedError, http.client.IncompleteRead, OSError):
                return
            finally:
                _close_upstream()

        resp = Response(generate(), status=status_code, mimetype=mime, headers=resp_headers, direct_passthrough=True)
        resp.call_on_close(_close_upstream)
        return resp

    def get_webapi_download_url(self, file_path, cfg=None):
        """Build an authenticated SYNO.FileStation.Download URL (for ffmpeg/ffprobe on remote VPS)."""
        if not cfg:
            cfg = self.get_config()
        syno_path = self.local_to_syno_path(file_path, cfg)
        if not syno_path:
            return None
        sid = self.get_valid_sid(cfg)
        if not sid:
            return None
        base_url = self.get_base_url(cfg)
        qs = urllib.parse.urlencode({
            "api": "SYNO.FileStation.Download",
            "version": "2",
            "method": "download",
            "path": json.dumps([syno_path]),
            "mode": "open",
            "_sid": sid
        })
        return f"{base_url}/webapi/entry.cgi?{qs}"

    def find_adjacent_subtitle_webapi(self, file_path, code=""):
        """Search the movie's Synology NAS folder for an adjacent .srt/.vtt/.ass subtitle file."""
        cfg = self.get_config()
        syno_path = self.local_to_syno_path(file_path, cfg)
        if not syno_path or "/" not in syno_path:
            return None
        sid = self.get_valid_sid(cfg)
        if not sid:
            return None
        folder_path = syno_path.rsplit("/", 1)[0]
        base_no_ext = os.path.splitext(os.path.basename(syno_path))[0].lower()
        code_lower = (code or "").lower()
        try:
            res = self._api_request("entry.cgi", {
                "api": "SYNO.FileStation.List",
                "version": "2",
                "method": "list",
                "folder_path": folder_path,
                "_sid": sid
            }, cfg)
            if not res.get("success"):
                return None
            files = res.get("data", {}).get("files", [])
            fallback = None
            for f in files:
                if f.get("isdir"):
                    continue
                name = f.get("name") or ""
                nlow = name.lower()
                if nlow.endswith(('.srt', '.vtt', '.ass', '.ssa')):
                    if (code_lower and code_lower in nlow) or (base_no_ext and base_no_ext in nlow) or 'sub' in nlow or 'thai' in nlow or 'ซับ' in nlow:
                        return f.get("path")
                    if not fallback:
                        fallback = f.get("path")
            return fallback
        except Exception:
            return None

    def fetch_file_bytes_webapi(self, file_path, max_bytes=10 * 1024 * 1024):
        """Fetch a small file (subtitle/poster) from Synology NAS via WebAPI."""
        cfg = self.get_config()
        syno_path = self.local_to_syno_path(file_path, cfg)
        if not syno_path:
            return None
        sid = self.get_valid_sid(cfg)
        if not sid:
            return None
        base_url = self.get_base_url(cfg)
        qs = urllib.parse.urlencode({
            "api": "SYNO.FileStation.Download",
            "version": "2",
            "method": "download",
            "path": json.dumps([syno_path]),
            "mode": "open",
            "_sid": sid
        })
        req = urllib.request.Request(f"{base_url}/webapi/entry.cgi?{qs}", headers={"User-Agent": "SynologyCinemaHub/2.0"})
        try:
            with urllib.request.urlopen(req, timeout=15, context=_make_ssl_context()) as resp:
                if resp.status == 200:
                    return resp.read(max_bytes)
        except Exception:
            pass
        return None

    def list_webapi_shares(self, custom_cfg=None, otp_code=None):
        """
        List shared folders on Synology NAS via FileStation API
        """
        cfg = custom_cfg or self.get_config()
        auth = self.login_webapi(cfg, otp_code=otp_code)
        if not auth.get("success"):
            return auth

        sid = auth["sid"]
        try:
            res = self._api_request("entry.cgi", {
                "api": "SYNO.FileStation.List",
                "version": "2",
                "method": "list_share",
                "_sid": sid
            }, cfg)
            if res.get("success"):
                shares = res.get("data", {}).get("shares", [])
                return {
                    "success": True,
                    "has_device_id": bool(auth.get("did") or cfg.get("nas_device_id")),
                    "shares": [{"name": s.get("name"), "path": s.get("path")} for s in shares]
                }
            return {"success": False, "error": f"ไม่สามารถดึงรายชื่อ Share Folder ได้ (Code: {res.get('error', {}).get('code')})"}
        except Exception as e:
            return {"success": False, "error": str(e)}

    def browse_directory(self, subpath=""):
        """
        Browse directory on NAS (via Local/SMB path or Synology FileStation API)
        """
        cfg = self.get_config()
        base_dir = self.get_active_local_path(cfg)

        if base_dir and os.path.exists(base_dir):
            # Sanitize subpath to prevent directory traversal outside base_dir
            norm_base = os.path.normpath(base_dir)
            clean_sub = subpath.strip("/\\")
            target_dir = os.path.normpath(os.path.join(norm_base, clean_sub)) if clean_sub else norm_base
            try:
                if os.path.commonpath([norm_base, target_dir]) != norm_base:
                    target_dir = norm_base
                    clean_sub = ""
            except ValueError:
                target_dir = norm_base
                clean_sub = ""

            if not os.path.isdir(target_dir):
                return {"success": False, "error": "ไม่พบโฟลเดอร์ที่ระบุ"}

            items = []
            try:
                with os.scandir(target_dir) as entries:
                    for entry in entries:
                        try:
                            is_dir = entry.is_dir()
                            stat = entry.stat()
                            rel = os.path.relpath(entry.path, base_dir).replace("\\", "/")
                            ext = os.path.splitext(entry.name)[1].lower() if not is_dir else ""
                            items.append({
                                "name": entry.name,
                                "rel_path": rel,
                                "full_path": entry.path,
                                "is_dir": is_dir,
                                "size": stat.st_size if not is_dir else 0,
                                "size_fmt": self._fmt_size(stat.st_size) if not is_dir else "-",
                                "modified": time.strftime("%Y-%m-%d %H:%M", time.localtime(stat.st_mtime)),
                                "ext": ext
                            })
                        except Exception:
                            continue
                # Sort directories first, then by name
                items.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
                return {
                    "success": True,
                    "mode": "local_smb",
                    "base_dir": base_dir,
                    "current_subpath": clean_sub.replace("\\", "/"),
                    "items": items
                }
            except Exception as e:
                return {"success": False, "error": str(e)}

        # Fallback: Synology WebAPI browse if configured
        if cfg.get("nas_username") and cfg.get("nas_password"):
            auth = self.login_webapi(cfg)
            if auth.get("success"):
                share_root = cfg["nas_share_path"].rstrip("/")
                safe_parts = [p for p in (subpath or "").replace("\\", "/").split("/") if p and p not in (".", "..")]
                folder_path = f"{share_root}/{'/'.join(safe_parts)}" if safe_parts else share_root
                try:
                    res = self._api_request("entry.cgi", {
                        "api": "SYNO.FileStation.List",
                        "version": "2",
                        "method": "list",
                        "folder_path": folder_path,
                        "additional": '["size","time"]',
                        "_sid": auth["sid"]
                    }, cfg)
                    if res.get("success"):
                        files = res.get("data", {}).get("files", [])
                        items = []
                        for f in files:
                            is_d = f.get("isdir", False)
                            sz = f.get("additional", {}).get("size", 0)
                            mtime = f.get("additional", {}).get("time", {}).get("mtime", 0)
                            full_p = f.get("path", "")
                            rel = full_p[len(share_root):].strip("/") if full_p.startswith(share_root) else full_p.lstrip("/")
                            items.append({
                                "name": f.get("name"),
                                "rel_path": rel,
                                "full_path": full_p,
                                "is_dir": is_d,
                                "size": sz,
                                "size_fmt": self._fmt_size(sz) if not is_d else "-",
                                "modified": time.strftime("%Y-%m-%d %H:%M", time.localtime(mtime)) if mtime else "-",
                                "ext": os.path.splitext(f.get("name", ""))[1].lower() if not is_d else ""
                            })
                        items.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
                        return {
                            "success": True,
                            "mode": "synology_webapi",
                            "base_dir": cfg["nas_share_path"],
                            "current_subpath": "/".join(safe_parts),
                            "items": items
                        }
                except Exception as e:
                    return {"success": False, "error": str(e)}

        return {
            "success": False,
            "error": "ไม่สามารถเข้าถึง Path ของ NAS ได้ กรุณาตั้งค่า Path หรือข้อมูลบัญชี Synology DSM ในหน้าตั้งค่า"
        }

    @staticmethod
    def _fmt_size(bytes_size):
        if bytes_size < 1024:
            return f"{bytes_size} B"
        elif bytes_size < 1024 ** 2:
            return f"{bytes_size / 1024:.1f} KB"
        elif bytes_size < 1024 ** 3:
            return f"{bytes_size / (1024 ** 2):.1f} MB"
        return f"{bytes_size / (1024 ** 3):.2f} GB"

nas_manager = SynologyNASManager()
