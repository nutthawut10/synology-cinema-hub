import sys
if sys.platform == 'win32':
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

import os
import re
import json
import time
import random
import socket
import threading
import base64
import shutil
import hashlib
import tempfile
import gzip
import hmac
from datetime import datetime
from functools import wraps
import urllib.parse
import pymysql
from flask import (
    Flask, render_template, request, jsonify, Response, send_file,
    redirect, session, send_from_directory, make_response
)
from werkzeug.security import generate_password_hash, check_password_hash

from flask_cors import CORS

from config import (
    SERVER_HOST, SERVER_PORT, SERVER_ALT_PORT, SYNOLOGY_NAS_URL,
    THUMBNAILS_DIR, ADMIN_USERNAME, ADMIN_PASSWORD, SECRET_KEY
)
from database import init_db, get_db, get_setting, set_setting
from scanner import scan_state, start_scan_async, get_active_media_path, clean_orphaned_movies
from streamer import (
    stream_video_range, stream_remux_mp4, hls_manager, sanitize_id, serve_cached_image,
    get_or_generate_thumbnail, capture_frame_to_thumbnail, convert_srt_to_vtt,
    convert_srt_bytes_to_vtt, probe_video_duration, extract_preview_frame,
    extract_embedded_subtitle_vtt, SUBTITLE_CACHE_DIR
)
from nas_connector import nas_manager
from metadata_fetcher import (
    fetch_metadata_for_code, update_movie_metadata,
    start_batch_fetch_async, stop_batch_fetch, meta_fetch_state, get_fetch_state, extract_jav_code
)
from auto_scanner import auto_scanner

app = Flask(__name__, static_folder='static', template_folder='templates')
app.secret_key = SECRET_KEY
app.config['SESSION_COOKIE_HTTPONLY'] = True
app.config['SESSION_COOKIE_SAMESITE'] = 'Lax'
app.config['MAX_CONTENT_LENGTH'] = 16 * 1024 * 1024
CORS(app, resources={r"/stream/*": {"origins": "*"}, r"/hls/*": {"origins": "*"}})

# Disable 30-day static caching on CSS/JS so UI updates apply immediately
app.config['SEND_FILE_MAX_AGE_DEFAULT'] = 0

# ==================== AUTH RATE LIMITER ====================
_auth_lock = threading.Lock()
_auth_failures = {}  # key -> {"count": int, "first_ts": float, "lock_until": float}

def _get_client_ip():
    return (request.headers.get('X-Forwarded-For') or request.remote_addr or 'unknown').split(',')[0].strip()

def _check_rate_limit(scope):
    key = f"{scope}:{_get_client_ip()}"
    now = time.time()
    with _auth_lock:
        rec = _auth_failures.get(key)
        if not rec:
            return 0
        if rec["lock_until"] > now:
            return int(rec["lock_until"] - now) + 1
        if now - rec["first_ts"] > 300:
            _auth_failures.pop(key, None)
        return 0

def safe_int(val, default=1):
    try:
        return int(val)
    except (ValueError, TypeError):
        return default

def format_bytes(num):
    if num < 1024:
        return f"{num} B"
    elif num < 1024 ** 2:
        return f"{num / 1024:.1f} KB"
    elif num < 1024 ** 3:
        return f"{num / (1024 ** 2):.1f} MB"
    elif num < 1024 ** 4:
        return f"{num / (1024 ** 3):.2f} GB"
    return f"{num / (1024 ** 4):.2f} TB"

def _record_auth_failure(scope):
    key = f"{scope}:{_get_client_ip()}"
    now = time.time()
    with _auth_lock:
        if len(_auth_failures) > 1000:
            expired = [k for k, v in _auth_failures.items() if now - v["first_ts"] > 300 and v["lock_until"] <= now]
            for k in expired:
                _auth_failures.pop(k, None)
        rec = _auth_failures.get(key)
        if not rec or (now - rec["first_ts"] > 300):
            rec = {"count": 1, "first_ts": now, "lock_until": 0.0}
        else:
            rec["count"] += 1
        if rec["count"] >= 5:
            rec["lock_until"] = now + 60
            rec["count"] = 0
        _auth_failures[key] = rec

def _reset_auth_failures(scope):
    key = f"{scope}:{_get_client_ip()}"
    with _auth_lock:
        _auth_failures.pop(key, None)

# ==================== AUTHENTICATION & PROFILE HELPERS ====================

_AVATAR_COLORS = ['#e11d48', '#8b5cf6', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#6366f1']

def get_current_user_id():
    uid = session.get('user_id')
    if uid is not None:
        try:
            return int(uid)
        except (ValueError, TypeError):
            pass
    return 1

def is_logged_in():
    return session.get('user_id') is not None

def get_current_role():
    if session.get('user_id') is not None:
        return session.get('role', 'user')
    if session.get('admin_logged_in') is True:
        return 'admin'
    return 'guest'

def is_admin():
    if session.get('admin_logged_in') is True and session.get('role', 'admin') == 'admin':
        return True
    return False

def log_security_event(event_type, username='', detail=''):
    try:
        ip = _get_client_ip()
        with get_db() as conn:
            cursor = conn.cursor()
            cursor.execute(
                "INSERT INTO security_audit_logs (event_type, username, ip_address, detail) VALUES (?, ?, ?, ?)",
                (str(event_type)[:64], str(username or '')[:100], str(ip or '')[:64], str(detail or '')[:500])
            )
    except Exception:
        pass

def _invalidate_user_lib_cache(uid=None):
    target_uid = uid if uid is not None else get_current_user_id()
    with _lib_cache_lock:
        if isinstance(_stats_cache, dict):
            _stats_cache.pop(target_uid, None)
        keys_to_del = [k for k in _folders_cache.keys() if isinstance(k, tuple) and len(k) == 3 and k[0] == target_uid]
        for k in keys_to_del:
            _folders_cache.pop(k, None)
        rec_keys_to_del = [k for k in _recs_cache.keys() if isinstance(k, tuple) and len(k) == 2 and k[0] == target_uid]
        for k in rec_keys_to_del:
            _recs_cache.pop(k, None)

def admin_required(f):
    @wraps(f)
    def decorated_function(*args, **kwargs):
        if not is_admin():
            if request.path.startswith('/api/'):
                status_code = 403 if is_logged_in() else 401
                return jsonify({
                    "error": "ต้องใช้สิทธิ์ผู้ดูแลระบบ (Admin) เท่านั้น",
                    "auth_required": not is_logged_in(),
                    "forbidden": is_logged_in()
                }), status_code
            next_url = urllib.parse.quote(request.full_path)
            return redirect(f"/login?next={next_url}")
        return f(*args, **kwargs)
    return decorated_function

@app.context_processor
def inject_auth_status():
    try:
        mtimes = [
            os.path.getmtime(os.path.join(app.static_folder, 'css', 'style.css')),
            os.path.getmtime(os.path.join(app.static_folder, 'js', 'player.js')),
            os.path.getmtime(os.path.join(app.static_folder, 'js', 'app.js')),
            os.path.getmtime(os.path.join(app.static_folder, 'js', 'admin.js'))
        ]
        asset_v = int(max(mtimes))
    except Exception:
        asset_v = int(time.time())
    return {
        "is_admin": is_admin(),
        "is_logged_in": is_logged_in(),
        "admin_user": session.get('admin_user', ''),
        "current_user": session.get('username', ''),
        "current_display_name": session.get('display_name', session.get('username', '')),
        "current_role": get_current_role(),
        "current_avatar_color": session.get('avatar_color', '#e11d48'),
        "current_user_id": get_current_user_id(),
        "asset_v": asset_v
    }

@app.after_request
def compress_and_cache(response):
    # Basic HTTP security headers
    response.headers.setdefault('X-Content-Type-Options', 'nosniff')
    response.headers.setdefault('X-Frame-Options', 'SAMEORIGIN')
    response.headers.setdefault('Referrer-Policy', 'strict-origin-when-cross-origin')
    response.headers.setdefault('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')

    # Cache versioned static assets aggressively; revalidate unversioned ones
    if request.path.startswith('/static/css/') or request.path.startswith('/static/js/'):
        if request.args.get('v'):
            response.headers['Cache-Control'] = 'public, max-age=31536000, immutable'
        else:
            response.headers['Cache-Control'] = 'no-cache, must-revalidate'

    # Compression for text, json, html, css, js responses
    if (response.status_code >= 200 and response.status_code < 300 and
        not response.direct_passthrough and 'Content-Encoding' not in response.headers):
        accept_encoding = request.headers.get('Accept-Encoding', '')
        if 'gzip' in accept_encoding.lower():
            content_type = response.mimetype or ''
            compressible = any(t in content_type for t in [
                'text/', 'application/json', 'application/javascript',
                'image/svg+xml', 'application/vnd.apple.mpegurl'
            ])
            if compressible:
                data = response.get_data()
                if len(data) >= 500:
                    compressed = gzip.compress(data, compresslevel=4)
                    response.set_data(compressed)
                    response.headers['Content-Encoding'] = 'gzip'
                    response.headers['Content-Length'] = len(compressed)
                    response.headers['Vary'] = 'Accept-Encoding'
    return response

# Initialize and migrate database on startup
init_db()
auto_scanner.start_daemon()

# ==================== IN-MEMORY PERFORMANCE CACHES ====================
_lib_cache_lock = threading.Lock()
_stats_cache = {}         # uid -> {"ts": float, "data": dict}
_folders_cache = {}       # (uid, req_path, sort) -> {"ts": float, "data": dict}
_recs_cache = {}          # (uid, limit) -> {"ts": float, "data": dict}
_movie_path_cache = {}    # movie_id -> file_path (bounded 500 entries)
_duration_probing_ids = set()

def invalidate_library_caches():
    with _lib_cache_lock:
        _stats_cache.clear()
        _folders_cache.clear()
        _recs_cache.clear()
        _movie_path_cache.clear()

def probe_duration_async(movie_id, file_path):
    if not movie_id or not file_path:
        return
    with _lib_cache_lock:
        if movie_id in _duration_probing_ids:
            return
        _duration_probing_ids.add(movie_id)

    def _worker():
        try:
            dur = probe_video_duration(file_path)
            if dur and dur > 0:
                conn = get_db()
                try:
                    conn.execute("UPDATE movies SET duration_sec = ? WHERE id = ?", (dur, movie_id))
                    conn.commit()
                finally:
                    conn.close()
        except Exception:
            pass
        finally:
            with _lib_cache_lock:
                _duration_probing_ids.discard(movie_id)

    threading.Thread(target=_worker, daemon=True).start()

def get_movie_variants(cursor, movie_code, current_id):
    """Retrieve all video variants (different qualities or multi-disc parts) for the same JAV code."""
    if not movie_code:
        return []
    cursor.execute("""
    SELECT id, code, title, quality, file_size, size_fmt, file_name, rel_path, extension, has_sub_thai, is_uncensored
    FROM movies 
    WHERE code = ? AND COALESCE(is_hidden, 0) = 0
    ORDER BY 
        CASE 
            WHEN quality LIKE '%4K%' THEN 4
            WHEN quality LIKE '%FHD%' THEN 3
            WHEN quality LIKE '%HD%' THEN 2
            ELSE 1 
        END DESC,
        file_size DESC
    """, (movie_code,))
    v_rows = [dict(v) for v in cursor.fetchall()]
    if len(v_rows) <= 1:
        return []

    variants = []
    for v in v_rows:
        fn = v['file_name'].upper()
        part_m = re.search(r'(CD\s*[-_]?\s*\d+[\s_-]?[A-Z]?|PART\s*[-_]?\s*\d+|DISC\s*[-_]?\s*\d+|\bEP\s*[-_]?\s*\d+|(?<=[-_ ])([A-D])(?=\.[A-Z0-9]+$|\s|$)|(?<=[0-9])([A-D])(?=\.[A-Z0-9]+$))', fn)
        part_label = part_m.group(0).strip('-_ ') if part_m else ''

        q = v.get('quality') or '1080p FHD'
        if '4K' in q: q_name = '4K Ultra HD'
        elif 'FHD' in q: q_name = '1080p FHD'
        elif 'HD' in q: q_name = '720p HD'
        else: q_name = 'SD'

        tags = []
        if v.get('has_sub_thai'): tags.append('ซับไทย')
        if v.get('is_uncensored'): tags.append('ไร้เซ็น')
        tag_str = f" • {', '.join(tags)}" if tags else ""

        if part_label:
            label = f"{part_label}: {q_name} ({v.get('size_fmt')}{tag_str})"
            short_label = f"{part_label} • {q_name}"
        else:
            label = f"{q_name} ({v.get('size_fmt')}{tag_str})"
            short_label = q_name

        variants.append({
            "id": v['id'],
            "label": label,
            "short_label": short_label,
            "quality": q_name,
            "part": part_label,
            "size_fmt": v.get('size_fmt'),
            "file_name": v['file_name'],
            "rel_path": v.get('rel_path'),
            "extension": v.get('extension'),
            "has_sub_thai": bool(v.get('has_sub_thai')),
            "is_uncensored": bool(v.get('is_uncensored')),
            "is_current": (v['id'] == current_id)
        })

    # Deduplicate identical file clones (e.g. same video file present in both Actress folder and Set folder)
    seen_signatures = set()
    deduped_variants = []

    # Priority: ensure the currently active file is retained
    for v in variants:
        if v['is_current']:
            sig = (v['part'], v['quality'], v['size_fmt'])
            seen_signatures.add(sig)
            deduped_variants.append(v)

    for v in variants:
        sig = (v['part'], v['quality'], v['size_fmt'])
        if sig not in seen_signatures:
            seen_signatures.add(sig)
            deduped_variants.append(v)

    # Re-sort to preserve quality order: 4K > FHD > HD > SD
    def _variant_sort_key(item):
        q = item.get('quality', '')
        q_score = 4 if '4K' in q else (3 if 'FHD' in q else (2 if 'HD' in q else 1))
        return (q_score, item.get('file_name', ''))

    deduped_variants.sort(key=_variant_sort_key, reverse=True)

    if len(deduped_variants) <= 1:
        return []

    return deduped_variants

# ==================== PAGE ROUTES ====================

@app.route('/')
def index():
    cfg = nas_manager.get_safe_config()
    return render_template('index.html', synology_url=nas_manager.get_base_url(cfg), nas_cfg=cfg)

@app.route('/manifest.json')
def root_manifest():
    return send_from_directory('static', 'manifest.json', mimetype='application/manifest+json')

@app.route('/sw.js')
def root_service_worker():
    resp = make_response(send_from_directory('static', 'sw.js', mimetype='application/javascript'))
    resp.headers['Service-Worker-Allowed'] = '/'
    resp.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    return resp

@app.route('/player/<movie_id>')
def player_page(movie_id):
    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
        if not row:
            return redirect('/')
        movie = dict(row)

        # Probe and cache video duration asynchronously if not yet stored
        if not movie.get("duration_sec") or float(movie.get("duration_sec") or 0) <= 0:
            probe_duration_async(movie_id, movie.get("file_path"))

        # Increment view counter
        cursor.execute("UPDATE movies SET views = COALESCE(views, 0) + 1 WHERE id = ?", (movie_id,))

        uid = get_current_user_id()
        cursor.execute("SELECT h.`current_time`, h.duration, h.percent FROM watch_history h WHERE h.user_id = ? AND h.movie_id = ?", (uid, movie_id))
        hist = cursor.fetchone()
        if hist:
            hp = dict(hist)
            try:
                hp["current_time"] = float(hp.get("current_time") or 0)
            except (ValueError, TypeError):
                hp["current_time"] = 0.0
            movie["watch_progress"] = hp
        else:
            movie["watch_progress"] = None

        cursor.execute("SELECT 1 FROM favorites WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
        movie["is_favorite"] = bool(cursor.fetchone())

        cursor.execute("SELECT 1 FROM saved_clips WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
        movie["is_saved"] = bool(cursor.fetchone())

        movie["variants"] = get_movie_variants(cursor, movie.get('code'), movie_id)

    cfg = nas_manager.get_config()
    resp = make_response(render_template('player.html', movie=movie, synology_url=nas_manager.get_base_url(cfg)))
    resp.headers['Cache-Control'] = 'no-cache, must-revalidate'
    return resp

@app.route('/login')
def login_page():
    if is_logged_in() or is_admin():
        default_next = '/admin' if is_admin() else '/'
        next_url = (request.args.get('next') or default_next).strip()
        if not next_url.startswith('/') or next_url.startswith('//'):
            next_url = default_next
        if next_url.startswith('/admin') and not is_admin():
            next_url = '/'
        return redirect(next_url)
    return render_template('login.html')

@app.route('/logout')
def logout_action():
    if is_logged_in():
        log_security_event('LOGOUT', session.get('username', ''), 'web logout')
    session.clear()
    return redirect('/')

def _set_user_session(user_row):
    uid = int(user_row['id'])
    uname = user_row['username']
    role = user_row.get('role') or 'user'
    display_name = user_row.get('display_name') or uname
    avatar_color = user_row.get('avatar_color') or '#e11d48'
    session['user_id'] = uid
    session['username'] = uname
    session['display_name'] = display_name
    session['role'] = role
    session['avatar_color'] = avatar_color
    session['viewer_unlocked'] = True
    if role == 'admin':
        session['admin_logged_in'] = True
        session['admin_user'] = uname
    else:
        session.pop('admin_logged_in', None)
        session.pop('admin_user', None)

@app.route('/api/auth/login', methods=['POST'])
def api_auth_login():
    wait_sec = _check_rate_limit('login')
    if wait_sec > 0:
        return jsonify({"success": False, "error": f"ลองผิดพลาดหลายครั้ง กรุณารอ {wait_sec} วินาทีแล้วลองใหม่"}), 429
    data = request.get_json(silent=True) or {}
    username = str(data.get('username') or '').strip()
    password = str(data.get('password') or '')
    if not username or not password:
        return jsonify({"success": False, "error": "กรุณากรอกชื่อผู้ใช้และรหัสผ่าน"}), 400

    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT id, username, password_hash, display_name, role, avatar_color, is_active FROM users WHERE username = ?",
            (username,)
        )
        user = cursor.fetchone()

        valid = False
        if user:
            try:
                valid = check_password_hash(user['password_hash'] or '', password)
            except Exception:
                valid = False
        elif hmac.compare_digest(username.encode('utf-8'), ADMIN_USERNAME.encode('utf-8')) and hmac.compare_digest(password.encode('utf-8'), ADMIN_PASSWORD.encode('utf-8')):
            # Bootstrap fallback if admin row is missing
            pw_hash = generate_password_hash(ADMIN_PASSWORD)
            cursor.execute(
                "INSERT INTO users (username, password_hash, display_name, role, avatar_color, is_active) VALUES (?, ?, ?, 'admin', '#e11d48', 1)",
                (ADMIN_USERNAME, pw_hash, ADMIN_USERNAME)
            )
            cursor.execute("SELECT id, username, password_hash, display_name, role, avatar_color, is_active FROM users WHERE username = ?", (ADMIN_USERNAME,))
            user = cursor.fetchone()
            valid = True

        if valid and user:
            if not int(user.get('is_active') or 0):
                log_security_event('LOGIN_BLOCKED', username, 'account disabled')
                return jsonify({"success": False, "error": "บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อผู้ดูแลระบบ"}), 403
            cursor.execute("UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?", (user['id'],))
            user_dict = dict(user)
        else:
            user_dict = None

    if user_dict:
        _reset_auth_failures('login')
        _set_user_session(user_dict)
        log_security_event('LOGIN_SUCCESS', user_dict['username'], f"role={user_dict['role']}")
        return jsonify({
            "success": True,
            "user_id": int(user_dict['id']),
            "username": user_dict['username'],
            "display_name": user_dict.get('display_name') or user_dict['username'],
            "role": user_dict.get('role') or 'user',
            "avatar_color": user_dict.get('avatar_color') or '#e11d48',
            "is_admin": (user_dict.get('role') == 'admin')
        })

    _record_auth_failure('login')
    log_security_event('LOGIN_FAILED', username, 'invalid credentials')
    return jsonify({"success": False, "error": "ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง"}), 401

@app.route('/api/auth/register', methods=['POST'])
def api_auth_register():
    wait_sec = _check_rate_limit('register')
    if wait_sec > 0:
        return jsonify({"success": False, "error": f"ทำรายการบ่อยเกินไป กรุณารอ {wait_sec} วินาที"}), 429

    data = request.get_json(silent=True) or {}
    username = str(data.get('username') or '').strip()
    password = str(data.get('password') or '')
    display_name = str(data.get('display_name') or '').strip() or username

    if not re.match(r'^[a-zA-Z0-9_.-]{3,32}$', username):
        return jsonify({"success": False, "error": "ชื่อผู้ใช้ต้องมี 3-32 ตัวอักษร (a-z, 0-9, _, ., -)"}), 400
    if len(password) < 6 or len(password) > 128:
        return jsonify({"success": False, "error": "รหัสผ่านต้องมีความยาวอย่างน้อย 6 ตัวอักษร"}), 400
    if len(display_name) > 50:
        display_name = display_name[:50]

    pw_hash = generate_password_hash(password)
    avatar_color = random.choice(_AVATAR_COLORS)
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT id FROM users WHERE username = ?", (username,))
            if cursor.fetchone():
                _record_auth_failure('register')
                return jsonify({"success": False, "error": "ชื่อผู้ใช้นี้ถูกใช้งานแล้ว"}), 409

            cursor.execute(
                "INSERT INTO users (username, password_hash, display_name, role, avatar_color, is_active, last_login) VALUES (?, ?, ?, 'user', ?, 1, CURRENT_TIMESTAMP)",
                (username, pw_hash, display_name, avatar_color)
            )
            cursor.execute("SELECT id, username, display_name, role, avatar_color, is_active FROM users WHERE username = ?", (username,))
            user = dict(cursor.fetchone())
    except pymysql.IntegrityError:
        _record_auth_failure('register')
        return jsonify({"success": False, "error": "ชื่อผู้ใช้นี้ถูกใช้งานแล้ว"}), 409

    _reset_auth_failures('register')
    _set_user_session(user)
    log_security_event('REGISTER_SUCCESS', username, 'role=user')
    return jsonify({
        "success": True,
        "user_id": int(user['id']),
        "username": user['username'],
        "display_name": user['display_name'],
        "role": user['role'],
        "avatar_color": user['avatar_color'],
        "is_admin": False
    })

@app.route('/api/auth/logout', methods=['POST'])
def api_auth_logout():
    if is_logged_in():
        log_security_event('LOGOUT', session.get('username', ''), 'api logout')
    session.clear()
    return jsonify({"success": True})

@app.route('/api/auth/status')
def api_auth_status():
    return jsonify({
        "logged_in": is_logged_in() or is_admin(),
        "is_admin": is_admin(),
        "user_id": get_current_user_id(),
        "username": session.get('username') or session.get('admin_user', ''),
        "display_name": session.get('display_name') or session.get('username', ''),
        "role": get_current_role(),
        "avatar_color": session.get('avatar_color', '#e11d48')
    })

@app.route('/api/auth/profile', methods=['GET', 'POST'])
def api_auth_profile():
    if not is_logged_in():
        return jsonify({"success": False, "error": "กรุณาเข้าสู่ระบบก่อน"}), 401
    uid = get_current_user_id()
    if request.method == 'GET':
        conn = get_db()
        try:
            cursor = conn.cursor()
            cursor.execute("SELECT id, username, display_name, role, avatar_color, created_at, last_login FROM users WHERE id = ?", (uid,))
            user = cursor.fetchone()
        finally:
            conn.close()
        if not user:
            return jsonify({"success": False, "error": "ไม่พบข้อมูลผู้ใช้"}), 404
        return jsonify({"success": True, "profile": dict(user)})

    data = request.get_json(silent=True) or {}
    display_name = str(data.get('display_name') or '').strip()
    avatar_color = str(data.get('avatar_color') or '').strip()
    with get_db() as conn:
        cursor = conn.cursor()
        if display_name:
            display_name = display_name[:50]
            cursor.execute("UPDATE users SET display_name = ? WHERE id = ?", (display_name, uid))
            session['display_name'] = display_name
        if avatar_color in _AVATAR_COLORS:
            cursor.execute("UPDATE users SET avatar_color = ? WHERE id = ?", (avatar_color, uid))
            session['avatar_color'] = avatar_color
    return jsonify({"success": True, "display_name": session.get('display_name'), "avatar_color": session.get('avatar_color')})

@app.route('/api/auth/change-password', methods=['POST'])
def api_auth_change_password():
    if not is_logged_in():
        return jsonify({"success": False, "error": "กรุณาเข้าสู่ระบบก่อน"}), 401
    wait_sec = _check_rate_limit('change_password')
    if wait_sec > 0:
        return jsonify({"success": False, "error": f"ลองผิดพลาดหลายครั้ง กรุณารอ {wait_sec} วินาทีแล้วลองใหม่"}), 429

    data = request.get_json(silent=True) or {}
    current_password = str(data.get('current_password') or '')
    new_password = str(data.get('new_password') or '')

    if not current_password or not new_password:
        return jsonify({"success": False, "error": "กรุณากรอกรหัสผ่านปัจจุบันและรหัสผ่านใหม่"}), 400
    if len(new_password) < 6 or len(new_password) > 128:
        return jsonify({"success": False, "error": "รหัสผ่านใหม่ต้องมีความยาว 6-128 ตัวอักษร"}), 400
    if current_password == new_password:
        return jsonify({"success": False, "error": "รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านปัจจุบัน"}), 400

    uid = get_current_user_id()
    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT id, username, password_hash FROM users WHERE id = ?", (uid,))
        user = cursor.fetchone()
        if not user:
            return jsonify({"success": False, "error": "ไม่พบข้อมูลผู้ใช้"}), 404
        try:
            valid = check_password_hash(user['password_hash'] or '', current_password)
        except Exception:
            valid = False
        if not valid:
            _record_auth_failure('change_password')
            log_security_event('PASSWORD_CHANGE_FAILED', user['username'], 'invalid current password')
            return jsonify({"success": False, "error": "รหัสผ่านปัจจุบันไม่ถูกต้อง"}), 400

        new_hash = generate_password_hash(new_password)
        cursor.execute("UPDATE users SET password_hash = ? WHERE id = ?", (new_hash, uid))
        uname = user['username']

    _reset_auth_failures('change_password')
    log_security_event('PASSWORD_CHANGED', uname, f"user_id={uid}")
    return jsonify({"success": True, "message": "เปลี่ยนรหัสผ่านเรียบร้อยแล้ว"})

@app.route('/api/auth/stats')
def api_auth_stats():
    """Return current user's personal viewing insights (works for logged-in users and default profile)."""
    uid = get_current_user_id()
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT
                (SELECT COUNT(*) FROM watch_history WHERE user_id = ? AND (percent > 1 OR `current_time` > 10)) as total_watched,
                (SELECT COALESCE(SUM(
                    CASE
                        WHEN duration > 0 AND `current_time` > duration THEN duration
                        WHEN `current_time` > 0 THEN `current_time`
                        ELSE 0
                    END
                ), 0) FROM watch_history WHERE user_id = ?) as total_watch_sec,
                (SELECT COUNT(*) FROM favorites WHERE user_id = ?) as favorites_count,
                (SELECT COUNT(*) FROM saved_clips WHERE user_id = ?) as saved_count,
                (SELECT COUNT(*) FROM playlists WHERE user_id = ?) as playlists_count
        """, (uid, uid, uid, uid, uid))
        row = cursor.fetchone() or {}
        total_watched = int(row.get('total_watched') or 0)
        total_watch_sec = float(row.get('total_watch_sec') or 0.0)
        watch_hours = round(total_watch_sec / 3600.0, 1)
        favorites_count = int(row.get('favorites_count') or 0)
        saved_count = int(row.get('saved_count') or 0)
        playlists_count = int(row.get('playlists_count') or 0)

        cursor.execute("""
            SELECT actress, SUM(score) as total_score
            FROM (
                SELECT m.actress, 3 as score
                FROM favorites f
                JOIN movies m ON f.movie_id = m.id
                WHERE f.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
                  AND m.actress IS NOT NULL AND m.actress != '' AND m.actress != 'Unknown Actress'
                UNION ALL
                SELECT m.actress, 2 as score
                FROM watch_history h
                JOIN movies m ON h.movie_id = m.id
                WHERE h.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
                  AND (h.percent > 1 OR h.`current_time` > 10)
                  AND m.actress IS NOT NULL AND m.actress != '' AND m.actress != 'Unknown Actress'
            ) t
            GROUP BY actress
            ORDER BY total_score DESC
            LIMIT 1
        """, (uid, uid))
        top_row = cursor.fetchone()
        top_actress = (top_row.get('actress') or '') if top_row else ''
    finally:
        conn.close()

    return jsonify({
        "success": True,
        "user_id": uid,
        "total_watched": total_watched,
        "watch_hours": watch_hours,
        "favorites_count": favorites_count,
        "saved_count": saved_count,
        "playlists_count": playlists_count,
        "top_actress": top_actress
    })

@app.route('/api/admin/users', methods=['GET'])
@admin_required
def api_admin_users():
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT u.id, u.username, u.display_name, u.role, u.avatar_color, u.is_active, u.created_at, u.last_login,
                   (SELECT COUNT(*) FROM favorites f WHERE f.user_id = u.id) as fav_count,
                   (SELECT COUNT(*) FROM watch_history h WHERE h.user_id = u.id) as hist_count,
                   (SELECT COUNT(*) FROM playlists p WHERE p.user_id = u.id) as playlist_count
            FROM users u
            ORDER BY u.id ASC
        """)
        users = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()
    return jsonify({"success": True, "users": users})

@app.route('/api/admin/users/<int:uid>/role', methods=['POST'])
@admin_required
def api_admin_user_role(uid):
    data = request.get_json(silent=True) or {}
    new_role = str(data.get('role') or '').strip().lower()
    if new_role not in ('admin', 'user'):
        return jsonify({"success": False, "error": "Role ไม่ถูกต้อง (admin หรือ user)"}), 400
    if uid == get_current_user_id() and new_role != 'admin':
        return jsonify({"success": False, "error": "ไม่สามารถลดสิทธิ์บัญชีที่กำลังใช้งานอยู่ได้"}), 400
    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT username FROM users WHERE id = ?", (uid,))
        target = cursor.fetchone()
        if not target:
            return jsonify({"success": False, "error": "ไม่พบผู้ใช้"}), 404
        cursor.execute("UPDATE users SET role = ? WHERE id = ?", (new_role, uid))
        target_name = target['username']
    log_security_event('ROLE_CHANGE', session.get('username', ''), f"target={target_name} role={new_role}")
    return jsonify({"success": True, "role": new_role})

@app.route('/api/admin/users/<int:uid>/toggle-active', methods=['POST'])
@admin_required
def api_admin_user_toggle_active(uid):
    if uid == get_current_user_id():
        return jsonify({"success": False, "error": "ไม่สามารถระงับบัญชีที่กำลังใช้งานอยู่ได้"}), 400
    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT username, is_active FROM users WHERE id = ?", (uid,))
        target = cursor.fetchone()
        if not target:
            return jsonify({"success": False, "error": "ไม่พบผู้ใช้"}), 404
        new_active = 0 if int(target['is_active'] or 0) else 1
        cursor.execute("UPDATE users SET is_active = ? WHERE id = ?", (new_active, uid))
        target_name = target['username']
    log_security_event('USER_STATUS_CHANGE', session.get('username', ''), f"target={target_name} is_active={new_active}")
    return jsonify({"success": True, "is_active": new_active})

@app.route('/api/admin/audit-logs', methods=['GET'])
@admin_required
def api_admin_audit_logs():
    limit = min(200, max(10, safe_int(request.args.get('limit'), 50)))
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT id, event_type, username, ip_address, detail, created_at FROM security_audit_logs ORDER BY id DESC LIMIT ?", (limit,))
        logs = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()
    return jsonify({"success": True, "logs": logs})

_pin_cache_lock = threading.Lock()
_pin_cache = {"ts": 0.0, "val": None}

def _get_viewer_pin():
    now = time.time()
    with _pin_cache_lock:
        if _pin_cache["val"] is not None and (now - _pin_cache["ts"]) < 30.0:
            return _pin_cache["val"]
    val = (get_setting('viewer_pin', '') or '').strip()
    with _pin_cache_lock:
        _pin_cache["val"] = val
        _pin_cache["ts"] = now
    return val

def _invalidate_viewer_pin_cache():
    with _pin_cache_lock:
        _pin_cache["val"] = None
        _pin_cache["ts"] = 0.0

@app.before_request
def check_viewer_privacy_pin():
    path = request.path or '/'
    exempt_prefixes = ('/static/', '/pin', '/login', '/logout', '/admin', '/api/auth/', '/api/privacy/', '/api/health', '/manifest.json', '/sw.js')
    if path.startswith(exempt_prefixes):
        return None
    pin = _get_viewer_pin()
    if not pin:
        return None
    if is_admin() or session.get('viewer_unlocked') is True:
        return None
    if path.startswith('/api/') or path.startswith('/stream/') or path.startswith('/hls/'):
        return jsonify({"error": "กรุณาปลดล็อก PIN ก่อนเข้าใช้งาน", "pin_required": True}), 401
    next_q = urllib.parse.quote(request.full_path.rstrip('?'))
    return redirect(f"/pin?next={next_q}")

@app.route('/pin')
def pin_lock_page():
    pin = _get_viewer_pin()
    if not pin or is_admin() or session.get('viewer_unlocked') is True:
        return redirect('/')
    return render_template('pin.html')

@app.route('/api/privacy/unlock', methods=['POST'])
def api_privacy_unlock():
    wait_sec = _check_rate_limit('pin')
    if wait_sec > 0:
        return jsonify({"success": False, "error": f"กรอก PIN ผิดหลายครั้ง กรุณารอ {wait_sec} วินาทีแล้วลองใหม่"}), 429
    data = request.get_json(silent=True) or {}
    entered = str(data.get('pin', '')).strip()
    expected = _get_viewer_pin()
    if not expected or hmac.compare_digest(entered.encode('utf-8'), expected.encode('utf-8')):
        _reset_auth_failures('pin')
        session['viewer_unlocked'] = True
        return jsonify({"success": True})
    _record_auth_failure('pin')
    return jsonify({"success": False, "error": "รหัส PIN ไม่ถูกต้อง"}), 401

@app.route('/api/privacy/lock', methods=['POST'])
def api_privacy_lock():
    session.pop('viewer_unlocked', None)
    return jsonify({"success": True})

@app.route('/api/admin/privacy-pin', methods=['GET', 'POST'])
@admin_required
def api_admin_privacy_pin():
    if request.method == 'GET':
        pin = _get_viewer_pin()
        return jsonify({"enabled": bool(pin), "pin_length": len(pin)})
    data = request.get_json(silent=True) or {}
    new_pin = str(data.get('pin', '')).strip()
    if new_pin and (not new_pin.isdigit() or len(new_pin) < 4 or len(new_pin) > 8):
        return jsonify({"success": False, "error": "PIN ต้องเป็นตัวเลข 4-8 หลัก"}), 400
    set_setting('viewer_pin', new_pin)
    _invalidate_viewer_pin_cache()
    if not new_pin:
        session['viewer_unlocked'] = True
    return jsonify({"success": True, "enabled": bool(new_pin), "message": "เปิดใช้งานล็อกรหัส PIN หน้าเว็บแล้ว" if new_pin else "ปิดระบบล็อก PIN หน้าเว็บแล้ว"})

@app.route('/admin')
@admin_required
def admin_page():
    cfg = nas_manager.get_safe_config()
    return render_template('admin.html', synology_url=nas_manager.get_base_url(cfg), nas_cfg=cfg)


# ==================== HEALTH, NAS & STATS API ====================

@app.route('/api/health')
def api_health():
    conn = None
    try:
        conn = get_db()
        cursor = conn.cursor()
        cursor.execute("SELECT COUNT(*) as total FROM movies WHERE COALESCE(is_hidden, 0) = 0")
        m_row = cursor.fetchone() or {}
        total_movies = int(m_row.get('total') or 0)
        migrations_version = 0
        try:
            cursor.execute("SELECT COALESCE(MAX(version), 0) as ver FROM schema_migrations")
            v_row = cursor.fetchone() or {}
            migrations_version = int(v_row.get('ver') or 0)
        except Exception:
            migrations_version = 0
        return jsonify({
            "status": "ok",
            "db": "ok",
            "total_movies": total_movies,
            "migrations_version": migrations_version
        })
    except Exception:
        return jsonify({
            "status": "error",
            "db": "error",
            "total_movies": 0,
            "migrations_version": 0
        }), 503
    finally:
        if conn:
            conn.close()

@app.route('/api/search/suggest')
def api_search_suggest():
    q = (request.args.get('q') or '').strip()[:100]
    uid = get_current_user_id()

    conn = get_db()
    try:
        cursor = conn.cursor()
        if q:
            escaped_q = q.replace('!', '!!').replace('%', '!%').replace('_', '!_')
            like_q = f"%{escaped_q}%"
            prefix_q = f"{escaped_q}%"

            cursor.execute("""
            SELECT id, code, title, actress, quality
            FROM movies
            WHERE COALESCE(is_hidden, 0) = 0
              AND (code LIKE ? ESCAPE '!' OR title LIKE ? ESCAPE '!' OR actress LIKE ? ESCAPE '!' OR tags LIKE ? ESCAPE '!')
            ORDER BY
              CASE
                WHEN code LIKE ? ESCAPE '!' THEN 0
                WHEN actress LIKE ? ESCAPE '!' THEN 1
                ELSE 2
              END,
              COALESCE(views, 0) DESC,
              COALESCE(file_mtime, 0) DESC
            LIMIT 6
            """, (like_q, like_q, like_q, like_q, prefix_q, prefix_q))
            movies = [dict(r) for r in cursor.fetchall()]

            cursor.execute("""
            SELECT m.actress as name, COUNT(m.id) as count
            FROM movies m
            LEFT JOIN actress_profiles ap ON m.actress = ap.name
            WHERE COALESCE(m.is_hidden, 0) = 0
              AND m.actress IS NOT NULL AND m.actress != '' AND m.actress != 'Unknown Actress'
              AND (m.actress LIKE ? ESCAPE '!' OR ap.jp_name LIKE ? ESCAPE '!')
            GROUP BY m.actress
            ORDER BY
              CASE WHEN m.actress LIKE ? ESCAPE '!' THEN 0 ELSE 1 END,
              count DESC
            LIMIT 4
            """, (like_q, like_q, prefix_q))
            actresses = [{"name": r["name"], "count": int(r["count"] or 0)} for r in cursor.fetchall()]

            cursor.execute("""
            SELECT id, title
            FROM playlists
            WHERE user_id = ? AND (title LIKE ? ESCAPE '!' OR description LIKE ? ESCAPE '!')
            ORDER BY updated_at DESC
            LIMIT 4
            """, (uid, like_q, like_q))
            playlists = [dict(r) for r in cursor.fetchall()]
        else:
            cursor.execute("""
            SELECT id, code, title, actress, quality
            FROM movies
            WHERE COALESCE(is_hidden, 0) = 0
            ORDER BY COALESCE(views, 0) DESC, COALESCE(file_mtime, 0) DESC
            LIMIT 6
            """)
            movies = [dict(r) for r in cursor.fetchall()]

            cursor.execute("""
            SELECT actress as name, COUNT(id) as count
            FROM movies
            WHERE COALESCE(is_hidden, 0) = 0
              AND actress IS NOT NULL AND actress != '' AND actress != 'Unknown Actress'
            GROUP BY actress
            ORDER BY count DESC
            LIMIT 4
            """)
            actresses = [{"name": r["name"], "count": int(r["count"] or 0)} for r in cursor.fetchall()]

            cursor.execute("""
            SELECT id, title
            FROM playlists
            WHERE user_id = ?
            ORDER BY updated_at DESC
            LIMIT 4
            """, (uid,))
            playlists = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()

    return jsonify({
        "query": q,
        "movies": movies,
        "actresses": actresses,
        "playlists": playlists
    })

@app.route('/api/nas-status')
def api_nas_status():
    return jsonify(nas_manager.check_status())

@app.route('/api/stats')
def api_stats():
    uid = get_current_user_id()
    now = time.time()
    with _lib_cache_lock:
        cached_stat = _stats_cache.get(uid)
        if cached_stat and cached_stat.get("data") is not None and (now - cached_stat["ts"]) < 30.0:
            return jsonify(cached_stat["data"])

    conn = get_db()
    try:
        cursor = conn.cursor()

        cursor.execute("""
        SELECT COUNT(*) as total,
               COALESCE(SUM(file_size), 0) as total_size,
               COUNT(DISTINCT CASE WHEN actress != 'Unknown Actress' THEN actress END) as total_actresses,
               COALESCE(SUM(CASE WHEN has_sub_thai = 1 THEN 1 ELSE 0 END), 0) as total_sub_thai,
               COALESCE(SUM(CASE WHEN is_uncensored = 1 THEN 1 ELSE 0 END), 0) as total_uncensored
        FROM movies
        WHERE COALESCE(is_hidden, 0) = 0
        """)
        row = cursor.fetchone() or {}
        total_movies = int(row.get('total') or 0)
        total_bytes = int(row.get('total_size') or 0)
        total_actresses = int(row.get('total_actresses') or 0)
        total_sub_thai = int(row.get('total_sub_thai') or 0)
        total_uncensored = int(row.get('total_uncensored') or 0)

        total_gb = round(total_bytes / (1024 ** 3), 1)
        total_tb = round(total_bytes / (1024 ** 4), 2)

        cursor.execute("""
        SELECT
            (SELECT COUNT(*) FROM favorites WHERE user_id = ?) as total_favorites,
            (SELECT COUNT(*) FROM saved_clips WHERE user_id = ?) as total_saved,
            (SELECT COUNT(*) FROM watch_history WHERE user_id = ? AND percent > 2) as total_history
        """, (uid, uid, uid))
        cnt_row = cursor.fetchone() or {}
        total_favorites = int(cnt_row.get('total_favorites') or 0)
        total_saved = int(cnt_row.get('total_saved') or 0)
        total_history = int(cnt_row.get('total_history') or 0)

        cursor.execute("SELECT extension, COUNT(*) as count FROM movies WHERE COALESCE(is_hidden, 0) = 0 GROUP BY extension ORDER BY count DESC")
        formats = [dict(r) for r in cursor.fetchall()]

        cursor.execute("SELECT quality, COUNT(*) as count FROM movies WHERE COALESCE(is_hidden, 0) = 0 GROUP BY quality ORDER BY count DESC")
        qualities = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()

    last_scan = get_setting('last_scan_time', 'Never')

    storage = nas_manager.get_storage_usage()

    payload = {
        "total_movies": total_movies,
        "total_gb": total_gb,
        "total_tb": total_tb,
        "total_actresses": total_actresses,
        "total_sub_thai": total_sub_thai,
        "total_uncensored": total_uncensored,
        "total_favorites": total_favorites,
        "total_saved": total_saved,
        "total_history": total_history,
        "formats": formats,
        "qualities": qualities,
        "last_scan": last_scan,
        "storage": storage
    }
    with _lib_cache_lock:
        if len(_stats_cache) > 200:
            _stats_cache.clear()
        _stats_cache[uid] = {"ts": time.time(), "data": payload}
    return jsonify(payload)


# ==================== MOVIES & CATALOG API ====================

@app.route('/api/folders')
def api_folders():
    """
    Hierarchical folder navigation derived from scanned NAS movies.
    Returns immediate subfolders (with 4-poster collage sample IDs, movie counts, sizes, latest_mtime)
    and direct movies in the requested folder path.
    """
    uid = get_current_user_id()
    req_path = request.args.get('path', '').strip().replace('\\', '/').strip('/')
    folder_sort = request.args.get('sort', 'newest').strip()
    cache_key = (uid, req_path, folder_sort)
    now = time.time()
    with _lib_cache_lock:
        cached = _folders_cache.get(cache_key)
        if cached and (now - cached["ts"]) < 30.0:
            return jsonify(cached["data"])

    conn = get_db()
    try:
        cursor = conn.cursor()
        folder_sql = """
        SELECT m.*,
               CASE WHEN f.movie_id IS NOT NULL THEN 1 ELSE 0 END as is_favorite,
               CASE WHEN s.movie_id IS NOT NULL THEN 1 ELSE 0 END as is_saved,
               COALESCE(h.percent, 0) as watch_percent
        FROM movies m
        LEFT JOIN favorites f ON m.id = f.movie_id AND f.user_id = ?
        LEFT JOIN saved_clips s ON m.id = s.movie_id AND s.user_id = ?
        LEFT JOIN watch_history h ON m.id = h.movie_id AND h.user_id = ?
        WHERE COALESCE(m.is_hidden, 0) = 0
        """
        folder_params = [uid, uid, uid]
        if req_path:
            escaped_fp = req_path.replace('!', '!!').replace('%', '!%').replace('_', '!_')
            win_prefix = escaped_fp.replace('/', '\\') + '\\%'
            unix_prefix = escaped_fp + '/%'
            folder_sql += " AND (m.rel_path LIKE ? ESCAPE '!' OR m.rel_path LIKE ? ESCAPE '!')"
            folder_params.extend([win_prefix, unix_prefix])
        folder_sql += " ORDER BY COALESCE(m.file_mtime, 0) DESC, m.code ASC"
        cursor.execute(folder_sql, folder_params)
        all_rows = cursor.fetchall()
    finally:
        conn.close()

    subfolders_map = {}
    direct_movies = []
    total_movies_in_tree = 0
    total_bytes_in_tree = 0

    prefix_with_slash = (req_path + '/') if req_path else ''

    for row in all_rows:
        rel = (row['rel_path'] or '').replace('\\', '/').strip('/')
        if not rel:
            continue

        if req_path:
            if not rel.startswith(prefix_with_slash):
                continue
            remainder = rel[len(prefix_with_slash):]
        else:
            remainder = rel

        total_movies_in_tree += 1
        fsize = row['file_size'] or 0
        fmtime = float(row['file_mtime'] or 0)
        fdate = row['file_date'] or ''
        total_bytes_in_tree += fsize

        parts = remainder.split('/')
        if len(parts) == 1:
            direct_movies.append(dict(row))
        else:
            sub_name = parts[0]
            sub_full_path = f"{req_path}/{sub_name}" if req_path else sub_name
            if sub_name not in subfolders_map:
                subfolders_map[sub_name] = {
                    "name": sub_name,
                    "path": sub_full_path,
                    "movie_count": 0,
                    "total_size": 0,
                    "sample_ids": [],
                    "child_dirs": set(),
                    "single_movie": None,
                    "has_sub_thai_count": 0,
                    "uncensored_count": 0,
                    "latest_mtime": fmtime,
                    "latest_date": fdate[:16] if fdate else ""
                }
            entry = subfolders_map[sub_name]
            entry["movie_count"] += 1
            entry["total_size"] += fsize
            if fmtime > entry["latest_mtime"]:
                entry["latest_mtime"] = fmtime
                entry["latest_date"] = fdate[:16] if fdate else ""
            if row["has_sub_thai"]:
                entry["has_sub_thai_count"] += 1
            if row["is_uncensored"]:
                entry["uncensored_count"] += 1
            if len(entry["sample_ids"]) < 4:
                entry["sample_ids"].append(row["id"])
            if len(parts) > 2:
                entry["child_dirs"].add(parts[1])
            if entry["movie_count"] == 1:
                entry["single_movie"] = {
                    "id": row["id"],
                    "code": row["code"],
                    "title": row["title"],
                    "quality": row["quality"],
                    "has_sub_thai": row["has_sub_thai"],
                    "is_uncensored": row["is_uncensored"]
                }
            else:
                entry["single_movie"] = None

    subfolders_list = []
    for name, info in subfolders_map.items():
        subfolders_list.append({
            "name": info["name"],
            "path": info["path"],
            "movie_count": info["movie_count"],
            "subfolder_count": len(info["child_dirs"]),
            "total_size": info["total_size"],
            "size_fmt": format_bytes(info["total_size"]),
            "sample_ids": info["sample_ids"],
            "single_movie": info["single_movie"],
            "has_sub_thai_count": info["has_sub_thai_count"],
            "uncensored_count": info["uncensored_count"],
            "latest_mtime": info["latest_mtime"],
            "latest_date": info["latest_date"]
        })

    def natural_name_key(item):
        n = item["name"].lower()
        m = re.match(r'^set\s*(\d+)$', n)
        if m:
            return (1, int(m.group(1)), n)
        return (0, 0, n)

    if folder_sort == 'newest':
        subfolders_list.sort(key=lambda x: (x["latest_mtime"], x["movie_count"]), reverse=True)
    elif folder_sort == 'oldest':
        subfolders_list.sort(key=lambda x: (x["latest_mtime"] if x["latest_mtime"] > 0 else 9999999999, x["name"].lower()))
    elif folder_sort == 'count':
        subfolders_list.sort(key=lambda x: x["movie_count"], reverse=True)
    else: # 'name'
        subfolders_list.sort(key=natural_name_key)

    breadcrumbs = [{"name": "คลังหลัก (Root)", "path": ""}]
    if req_path:
        acc = []
        for seg in req_path.split('/'):
            acc.append(seg)
            breadcrumbs.append({
                "name": seg,
                "path": "/".join(acc)
            })

    parent_path = None
    if req_path:
        segs = req_path.split('/')
        parent_path = "/".join(segs[:-1])

    folder_payload = {
        "current_path": req_path,
        "parent_path": parent_path,
        "breadcrumbs": breadcrumbs,
        "subfolders": subfolders_list,
        "direct_movies": direct_movies,
        "total_movies_in_tree": total_movies_in_tree,
        "total_size_fmt": format_bytes(total_bytes_in_tree)
    }
    with _lib_cache_lock:
        if len(_folders_cache) > 100:
            _folders_cache.clear()
        _folders_cache[cache_key] = {"ts": time.time(), "data": folder_payload}
    return jsonify(folder_payload)

@app.route('/api/movies')
def api_movies():
    search = request.args.get('search', '').strip()
    actress = request.args.get('actress', '').strip()
    collection = request.args.get('collection', '').strip()
    studio = request.args.get('studio', '').strip()
    min_rating = safe_int(request.args.get('min_rating'), 0)
    folder_path = request.args.get('folder_path', '').strip().replace('\\', '/').strip('/')
    quality = request.args.get('quality', '').strip()
    sub_thai = request.args.get('sub_thai', '').strip()
    uncensored = request.args.get('uncensored', '').strip()
    favorites_only = request.args.get('favorites', '').strip()
    saved_only = request.args.get('saved', '').strip()
    history_only = request.args.get('history', '').strip()
    playlist_id = request.args.get('playlist', '').strip()
    include_hidden = (request.args.get('include_hidden', '0') == '1') and is_admin()
    sort_by = request.args.get('sort', 'newest')
    page = max(1, safe_int(request.args.get('page'), 1))
    per_page = min(100, max(6, safe_int(request.args.get('per_page'), 24)))
    
    uid = get_current_user_id()
    query = """
    SELECT m.*, 
           CASE WHEN f.movie_id IS NOT NULL THEN 1 ELSE 0 END as is_favorite,
           CASE WHEN s.movie_id IS NOT NULL THEN 1 ELSE 0 END as is_saved,
           s.created_at as saved_at,
           COALESCE(h.percent, 0) as watch_percent,
           COALESCE(h.`current_time`, 0) as watch_time,
           h.last_watched as last_watched
    FROM movies m
    LEFT JOIN favorites f ON m.id = f.movie_id AND f.user_id = ?
    LEFT JOIN saved_clips s ON m.id = s.movie_id AND s.user_id = ?
    LEFT JOIN watch_history h ON m.id = h.movie_id AND h.user_id = ?
    WHERE 1=1
    """
    params = [uid, uid, uid]

    if not include_hidden:
        query += " AND COALESCE(m.is_hidden, 0) = 0"
    
    if search:
        escaped_s = search.replace('!', '!!').replace('%', '!%').replace('_', '!_')
        query += " AND (m.code LIKE ? ESCAPE '!' OR m.title LIKE ? ESCAPE '!' OR m.actress LIKE ? ESCAPE '!' OR m.folder_name LIKE ? ESCAPE '!' OR m.tags LIKE ? ESCAPE '!')"
        like_term = f"%{escaped_s}%"
        params.extend([like_term, like_term, like_term, like_term, like_term])
        
    if actress:
        query += " AND m.actress = ?"
        params.append(actress)
        
    if collection:
        query += " AND m.collection = ?"
        params.append(collection)

    if studio:
        query += " AND m.studio = ?"
        params.append(studio)

    if min_rating > 0:
        query += " AND COALESCE(m.rating, 0) >= ?"
        params.append(min_rating)

    if folder_path:
        escaped_fp = folder_path.replace('!', '!!').replace('%', '!%').replace('_', '!_')
        win_prefix = escaped_fp.replace('/', '\\') + '\\%'
        unix_prefix = escaped_fp + '/%'
        query += " AND (m.rel_path LIKE ? ESCAPE '!' OR m.rel_path LIKE ? ESCAPE '!')"
        params.extend([win_prefix, unix_prefix])
        
    if quality:
        if quality.upper() == 'SD':
            query += " AND m.quality = 'SD'"
        else:
            query += " AND m.quality LIKE ?"
            params.append(f"%{quality}%")
        
    if sub_thai == '1':
        query += " AND m.has_sub_thai = 1"
        
    if uncensored == '1':
        query += " AND m.is_uncensored = 1"

    if favorites_only == '1':
        query += " AND f.movie_id IS NOT NULL"

    if saved_only == '1':
        query += " AND s.movie_id IS NOT NULL"

    if history_only == '1':
        query += " AND h.movie_id IS NOT NULL AND h.percent > 1"

    if playlist_id:
        query += " AND m.id IN (SELECT pm.movie_id FROM playlist_movies pm JOIN playlists p ON pm.playlist_id = p.id WHERE pm.playlist_id = ? AND p.user_id = ?)"
        params.extend([playlist_id, uid])
        
    # If grouped_by_code is requested (default: true for catalog browsing)
    group_by_code = (request.args.get('group', '1') == '1') and not playlist_id

    if group_by_code and not folder_path:
        # Group duplicates under the same JAV code so only 1 primary card appears on grid
        grouped_query = f"""
        WITH filtered_movies AS (
            {query}
        ),
        ranked_movies AS (
            SELECT *,
                   ROW_NUMBER() OVER (
                       PARTITION BY CASE WHEN code != '' AND code IS NOT NULL THEN code ELSE id END
                       ORDER BY 
                           CASE 
                               WHEN quality LIKE '%4K%' THEN 4
                               WHEN quality LIKE '%FHD%' THEN 3
                               WHEN quality LIKE '%HD%' THEN 2
                               ELSE 1 
                           END DESC,
                           file_size DESC,
                           file_mtime DESC
                   ) as rn,
                   COUNT(*) OVER (
                       PARTITION BY CASE WHEN code != '' AND code IS NOT NULL THEN code ELSE id END
                   ) as raw_count,
                   (
                       DENSE_RANK() OVER (
                           PARTITION BY CASE WHEN code != '' AND code IS NOT NULL THEN code ELSE id END 
                           ORDER BY file_size
                       ) + 
                       DENSE_RANK() OVER (
                           PARTITION BY CASE WHEN code != '' AND code IS NOT NULL THEN code ELSE id END 
                           ORDER BY file_size DESC
                       ) - 1
                   ) as version_count
            FROM filtered_movies
        )
        SELECT * FROM ranked_movies WHERE rn = 1
        """
        count_query = f"SELECT COUNT(*) FROM ({grouped_query}) AS sub"
        main_query = grouped_query
    else:
        count_query = f"SELECT COUNT(*) FROM ({query}) AS sub"
        main_query = query

    if saved_only == '1' and sort_by == 'newest':
        main_query += " ORDER BY saved_at DESC"
    elif history_only == '1' and sort_by == 'newest':
        main_query += " ORDER BY last_watched DESC"
    elif sort_by == 'oldest':
        main_query += " ORDER BY COALESCE(file_mtime, 0) ASC, id ASC"
    elif sort_by == 'title':
        main_query += " ORDER BY title ASC"
    elif sort_by == 'size_desc':
        main_query += " ORDER BY file_size DESC, COALESCE(file_mtime, 0) DESC"
    elif sort_by == 'size_asc':
        main_query += " ORDER BY file_size ASC, COALESCE(file_mtime, 0) DESC"
    elif sort_by == 'code':
        main_query += " ORDER BY CASE WHEN code = '' OR code IS NULL THEN 1 ELSE 0 END, code ASC"
    elif sort_by == 'code_desc':
        main_query += " ORDER BY CASE WHEN code = '' OR code IS NULL THEN 1 ELSE 0 END, code DESC"
    elif sort_by == 'views':
        main_query += " ORDER BY COALESCE(views, 0) DESC, COALESCE(file_mtime, 0) DESC"
    else: # newest (default)
        main_query += " ORDER BY COALESCE(file_mtime, 0) DESC, id DESC"
        
    offset = (page - 1) * per_page
    main_query += " LIMIT ? OFFSET ?"

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(count_query, params)
        cnt_row = cursor.fetchone()
        total_count = int(cnt_row[0]) if cnt_row else 0

        cursor.execute(main_query, params + [per_page, offset])
        movies = [dict(row) for row in cursor.fetchall()]
    finally:
        conn.close()
    
    total_pages = max(1, (total_count + per_page - 1) // per_page)
    
    return jsonify({
        "movies": movies,
        "total": total_count,
        "page": page,
        "per_page": per_page,
        "total_pages": total_pages
    })

@app.route('/api/movies/random')
def api_movies_random():
    """Return a single random visible movie (optionally filtered by actress/sub_thai/uncensored)"""
    actress = request.args.get('actress', '').strip()
    sub_thai = request.args.get('sub_thai', '')
    uncensored = request.args.get('uncensored', '')

    where = ["COALESCE(is_hidden, 0) = 0"]
    params = []
    if actress and actress != 'All':
        where.append("actress = ?")
        params.append(actress)
    if sub_thai == '1':
        where.append("has_sub_thai = 1")
    if uncensored == '1':
        where.append("is_uncensored = 1")

    conn = get_db()
    try:
        cursor = conn.cursor()
        where_sql = ' AND '.join(where)
        cursor.execute(f"SELECT COUNT(*) as cnt FROM movies WHERE {where_sql}", params)
        cnt_row = cursor.fetchone() or {}
        total_matches = int(cnt_row.get('cnt') or 0)
        row = None
        if total_matches > 0:
            rand_offset = random.randint(0, total_matches - 1)
            cursor.execute(
                f"SELECT id, code, title, actress FROM movies WHERE {where_sql} LIMIT 1 OFFSET ?",
                params + [rand_offset]
            )
            row = cursor.fetchone()
    finally:
        conn.close()
    if not row:
        return jsonify({"success": False, "error": "ไม่พบภาพยนตร์ที่ตรงเงื่อนไข"}), 404
    return jsonify({"success": True, "movie": dict(row)})

@app.route('/api/recommendations')
def api_recommendations():
    """Per-user personalized recommendations (up to 12 visible movies)."""
    uid = get_current_user_id()
    limit = min(24, max(4, safe_int(request.args.get('limit'), 12)))
    cache_key = (uid, limit)
    now = time.time()
    with _lib_cache_lock:
        cached = _recs_cache.get(cache_key)
        if cached and (now - cached["ts"]) < 30.0:
            return jsonify(cached["data"])

    conn = get_db()
    try:
        cursor = conn.cursor()

        # 1. Top actresses for this user (favorites=3, watch_history=2, saved_clips=1)
        cursor.execute("""
            SELECT actress, SUM(score) as total_score
            FROM (
                SELECT m.actress, 3 as score
                FROM favorites f
                JOIN movies m ON f.movie_id = m.id
                WHERE f.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
                  AND m.actress IS NOT NULL AND m.actress != '' AND m.actress != 'Unknown Actress'
                UNION ALL
                SELECT m.actress, 2 as score
                FROM watch_history h
                JOIN movies m ON h.movie_id = m.id
                WHERE h.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
                  AND (h.percent > 1 OR h.`current_time` > 10)
                  AND m.actress IS NOT NULL AND m.actress != '' AND m.actress != 'Unknown Actress'
                UNION ALL
                SELECT m.actress, 1 as score
                FROM saved_clips s
                JOIN movies m ON s.movie_id = m.id
                WHERE s.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
                  AND m.actress IS NOT NULL AND m.actress != '' AND m.actress != 'Unknown Actress'
            ) t
            GROUP BY actress
            ORDER BY total_score DESC
            LIMIT 5
        """, (uid, uid, uid))
        top_actresses = [r['actress'] for r in cursor.fetchall() if r.get('actress')]

        # 2. Top collections for this user
        cursor.execute("""
            SELECT collection, SUM(score) as total_score
            FROM (
                SELECT m.collection, 3 as score
                FROM favorites f
                JOIN movies m ON f.movie_id = m.id
                WHERE f.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
                  AND m.collection IS NOT NULL AND m.collection != ''
                UNION ALL
                SELECT m.collection, 2 as score
                FROM watch_history h
                JOIN movies m ON h.movie_id = m.id
                WHERE h.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
                  AND (h.percent > 1 OR h.`current_time` > 10)
                  AND m.collection IS NOT NULL AND m.collection != ''
                UNION ALL
                SELECT m.collection, 1 as score
                FROM saved_clips s
                JOIN movies m ON s.movie_id = m.id
                WHERE s.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
                  AND m.collection IS NOT NULL AND m.collection != ''
            ) t
            GROUP BY collection
            ORDER BY total_score DESC
            LIMIT 4
        """, (uid, uid, uid))
        top_collections = [r['collection'] for r in cursor.fetchall() if r.get('collection')]

        recommendations = []
        seen_ids = set()
        seen_codes = set()

        def _append_candidates(rows, reason_fn, max_to_add, per_actress_cap=None):
            added = 0
            actress_counts = {}
            for r in rows:
                if len(recommendations) >= limit or added >= max_to_add:
                    break
                mid = r['id']
                code_key = (r.get('code') or '').strip().upper()
                if mid in seen_ids or (code_key and code_key in seen_codes):
                    continue
                if per_actress_cap is not None:
                    act = r.get('actress') or ''
                    if act and actress_counts.get(act, 0) >= per_actress_cap:
                        continue
                    if act:
                        actress_counts[act] = actress_counts.get(act, 0) + 1
                item = dict(r)
                item['reason'] = reason_fn(item)
                recommendations.append(item)
                seen_ids.add(mid)
                if code_key:
                    seen_codes.add(code_key)
                added += 1

        base_select = """
            SELECT m.id, m.code, m.title, m.actress, m.collection, m.quality,
                   m.has_sub_thai, m.is_uncensored, m.duration_sec, m.views,
                   m.rating, m.file_date, m.file_mtime, m.size_fmt,
                   CASE WHEN f.movie_id IS NOT NULL THEN 1 ELSE 0 END as is_favorite,
                   CASE WHEN s.movie_id IS NOT NULL THEN 1 ELSE 0 END as is_saved,
                   COALESCE(h.percent, 0) as watch_percent
            FROM movies m
            LEFT JOIN favorites f ON m.id = f.movie_id AND f.user_id = ?
            LEFT JOIN saved_clips s ON m.id = s.movie_id AND s.user_id = ?
            LEFT JOIN watch_history h ON m.id = h.movie_id AND h.user_id = ?
        """

        # 3. Recommend unwatched or <80%-watched movies from top actresses
        if top_actresses:
            ph = ",".join(["?"] * len(top_actresses))
            cursor.execute(f"""
                {base_select}
                WHERE COALESCE(m.is_hidden, 0) = 0
                  AND m.actress IN ({ph})
                  AND (h.movie_id IS NULL OR COALESCE(h.percent, 0) < 80)
                ORDER BY COALESCE(m.views, 0) DESC, COALESCE(m.file_mtime, 0) DESC
                LIMIT 40
            """, [uid, uid, uid] + top_actresses)
            actress_cap = 3 if len(top_actresses) >= 2 else 6
            _append_candidates(
                cursor.fetchall(),
                lambda _: "จากนางเอกที่คุณชอบ",
                max_to_add=max(4, limit // 2),
                per_actress_cap=actress_cap
            )

        # 4. Recommend unwatched or <80%-watched movies from top collections
        if top_collections and len(recommendations) < limit:
            ph = ",".join(["?"] * len(top_collections))
            cursor.execute(f"""
                {base_select}
                WHERE COALESCE(m.is_hidden, 0) = 0
                  AND m.collection IN ({ph})
                  AND (h.movie_id IS NULL OR COALESCE(h.percent, 0) < 80)
                ORDER BY COALESCE(m.views, 0) DESC, COALESCE(m.file_mtime, 0) DESC
                LIMIT 40
            """, [uid, uid, uid] + top_collections)
            remaining_for_col = max(3, limit - len(recommendations) - 2) if (len(recommendations) + 2 < limit) else (limit - len(recommendations))
            _append_candidates(
                cursor.fetchall(),
                lambda _: "หมวดหมู่ที่ดูบ่อย",
                max_to_add=remaining_for_col
            )

        # 5. Backfill with popular / newest unwatched or <80%-watched movies
        if len(recommendations) < limit:
            cursor.execute(f"""
                {base_select}
                WHERE COALESCE(m.is_hidden, 0) = 0
                  AND (h.movie_id IS NULL OR COALESCE(h.percent, 0) < 80)
                ORDER BY COALESCE(m.views, 0) DESC, COALESCE(m.file_mtime, 0) DESC
                LIMIT 50
            """, (uid, uid, uid))
            _append_candidates(
                cursor.fetchall(),
                lambda item: "ยอดนิยมในคลัง" if int(item.get('views') or 0) > 0 else "มาใหม่ล่าสุด",
                max_to_add=limit - len(recommendations)
            )

        # 6. Final fallback if library is small and user already watched >=80% of most movies
        if len(recommendations) < limit:
            cursor.execute(f"""
                {base_select}
                WHERE COALESCE(m.is_hidden, 0) = 0
                ORDER BY COALESCE(m.views, 0) DESC, COALESCE(m.file_mtime, 0) DESC
                LIMIT 30
            """, (uid, uid, uid))
            _append_candidates(
                cursor.fetchall(),
                lambda _: "ยอดนิยมในคลัง",
                max_to_add=limit - len(recommendations)
            )
    finally:
        conn.close()

    payload = {
        "recommendations": recommendations,
        "total": len(recommendations)
    }
    with _lib_cache_lock:
        if len(_recs_cache) > 200:
            _recs_cache.clear()
        _recs_cache[cache_key] = {"ts": time.time(), "data": payload}
    return jsonify(payload)

@app.route('/api/movie/<movie_id>')
def api_movie_detail(movie_id):
    uid = get_current_user_id()
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
        if not row:
            return jsonify({"error": "Movie not found"}), 404
            
        movie = dict(row)

        if not movie.get("duration_sec") or float(movie.get("duration_sec") or 0) <= 0:
            probe_duration_async(movie_id, movie.get("file_path"))
        
        cursor.execute("SELECT 1 FROM favorites WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
        movie["is_favorite"] = bool(cursor.fetchone())

        cursor.execute("SELECT 1 FROM saved_clips WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
        movie["is_saved"] = bool(cursor.fetchone())
        
        cursor.execute("SELECT h.`current_time`, h.duration, h.percent FROM watch_history h WHERE h.user_id = ? AND h.movie_id = ?", (uid, movie_id))
        hist = cursor.fetchone()
        if hist:
            hp = dict(hist)
            try:
                hp["current_time"] = float(hp.get("current_time") or 0)
            except (ValueError, TypeError):
                hp["current_time"] = 0.0
            movie["watch_progress"] = hp
        else:
            movie["watch_progress"] = None

        cursor.execute("""
        SELECT * FROM scene_markers WHERE user_id = ? AND movie_id = ? ORDER BY time_sec ASC
        """, (uid, movie_id))
        markers = [dict(m) for m in cursor.fetchall()]

        # Alternate Quality / Multi-part Versions of the SAME movie
        variants = get_movie_variants(cursor, movie.get('code'), movie_id)
        
        # 1. More works by the SAME ACTRESS (if known)
        actress_name = movie.get('actress') or ''
        actress_movies = []
        if actress_name and actress_name != 'Unknown Actress':
            cursor.execute("""
            SELECT * FROM movies 
            WHERE actress = ? AND id != ? AND COALESCE(is_hidden, 0) = 0
            ORDER BY COALESCE(file_mtime, 0) DESC
            LIMIT 15
            """, (actress_name, movie_id))
            actress_movies = [dict(r) for r in cursor.fetchall()]

        # 2. More works in the SAME SET / COLLECTION / SERIES
        collection_name = movie.get('collection') or ''
        series_name = movie.get('series') or ''
        collection_movies = []
        if collection_name:
            cursor.execute("""
            SELECT * FROM movies 
            WHERE collection = ? AND id != ? AND COALESCE(is_hidden, 0) = 0
            ORDER BY COALESCE(file_mtime, 0) DESC
            LIMIT 15
            """, (collection_name, movie_id))
            collection_movies = [dict(r) for r in cursor.fetchall()]

        # 3. Overall Related (combines actress, series/collection, studio)
        cursor.execute("""
        SELECT * FROM movies 
        WHERE (actress = ? OR collection = ? OR (studio != '' AND studio = ?)) 
          AND id != ? AND COALESCE(is_hidden, 0) = 0
        ORDER BY CASE 
            WHEN actress = ? AND actress != 'Unknown Actress' THEN 0 
            WHEN series != '' AND series = ? THEN 1
            WHEN collection = ? THEN 2
            ELSE 3 
        END, RAND()
        LIMIT 20
        """, (actress_name, collection_name, movie.get('studio') or '', movie_id, 
              actress_name, series_name, collection_name))
        related = [dict(r) for r in cursor.fetchall()]

        # Actress profile statistics (for linking actress info card)
        actress_info = None
        if actress_name and actress_name != 'Unknown Actress':
            cursor.execute("""
            SELECT COUNT(*) as movie_count, SUM(file_size) as total_size
            FROM movies 
            WHERE actress = ? AND COALESCE(is_hidden, 0) = 0
            """, (actress_name,))
            act_stat = cursor.fetchone()
            actress_info = {
                "name": actress_name,
                "movie_count": act_stat['movie_count'] if act_stat else 0,
                "total_size_fmt": format_bytes((act_stat['total_size'] if act_stat else 0) or 0)
            }
    finally:
        conn.close()
    
    return jsonify({
        "movie": movie,
        "variants": variants,
        "markers": markers,
        "related": related,
        "actress_movies": actress_movies,
        "collection_movies": collection_movies,
        "actress_info": actress_info
    })

@app.route('/api/actresses')
def api_actresses():
    search = request.args.get('search', '').strip()
    sort = request.args.get('sort', 'count') # count, name, views
    page = max(1, safe_int(request.args.get('page'), 1))
    per_page = min(100, max(12, safe_int(request.args.get('per_page'), 48)))

    where_clause = "WHERE m.actress IS NOT NULL AND m.actress != '' AND m.actress != 'Unknown Actress' AND COALESCE(m.is_hidden, 0) = 0"
    params = []
    if search:
        where_clause += " AND (m.actress LIKE ? OR ap.jp_name LIKE ?)"
        params.extend([f"%{search}%", f"%{search}%"])

    count_sql = f"""
    SELECT COUNT(DISTINCT m.actress)
    FROM movies m
    LEFT JOIN actress_profiles ap ON m.actress = ap.name
    {where_clause}
    """

    order_sql = "ORDER BY movie_count DESC, total_views DESC"
    if sort == 'name':
        order_sql = "ORDER BY actress ASC"
    elif sort == 'views':
        order_sql = "ORDER BY total_views DESC, movie_count DESC"

    offset = (page - 1) * per_page
    query_sql = f"""
    SELECT m.actress,
           COUNT(m.id) as movie_count,
           COUNT(m.id) as count,
           SUM(COALESCE(m.file_size, 0)) as total_size,
           SUM(COALESCE(m.views, 0)) as total_views,
           MAX(m.id) as sample_movie_id,
           COALESCE(ap.jp_name, '') as jp_name,
           COALESCE(ap.bio, '') as bio,
           COALESCE(ap.is_featured, 0) as is_featured
    FROM movies m
    LEFT JOIN actress_profiles ap ON m.actress = ap.name
    {where_clause}
    GROUP BY m.actress
    {order_sql}
    LIMIT ? OFFSET ?
    """

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(count_sql, params)
        cnt_row = cursor.fetchone()
        total_actresses = int(cnt_row[0]) if cnt_row else 0

        cursor.execute(query_sql, params + [per_page, offset])
        rows = []
        for r in cursor.fetchall():
            d = dict(r)
            d['size_fmt'] = format_bytes(d.get('total_size') or 0)
            rows.append(d)
    finally:
        conn.close()

    total_pages = max(1, (total_actresses + per_page - 1) // per_page)
    return jsonify({
        "actresses": rows,
        "total": total_actresses,
        "page": page,
        "per_page": per_page,
        "total_pages": total_pages
    })

@app.route('/api/collections')
def api_collections():
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        SELECT collection, COUNT(*) as count
        FROM movies 
        WHERE COALESCE(is_hidden, 0) = 0
        GROUP BY collection
        ORDER BY count DESC
        """)
        collections = [dict(row) for row in cursor.fetchall()]

        cursor.execute("""
        SELECT studio, COUNT(*) as count
        FROM movies
        WHERE COALESCE(is_hidden, 0) = 0 AND studio IS NOT NULL AND studio != ''
        GROUP BY studio
        ORDER BY count DESC
        LIMIT 100
        """)
        studios = [dict(row) for row in cursor.fetchall()]
    finally:
        conn.close()
    return jsonify({"collections": collections, "studios": studios})


# ==================== STREAMING, POSTER & PLAYER ACTIONS ====================

@app.route('/stream/<movie_id>')
def stream_movie(movie_id):
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT file_path, extension, file_size FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
    finally:
        conn.close()
    
    if not row or not row['file_path']:
        return Response("Video file not found on NAS", status=404)
        
    file_path = row['file_path']
    remux = request.args.get('remux', '0') == '1'
    start_time = request.args.get('start', '00:00:00')
    
    if remux:
        return stream_remux_mp4(file_path, start_time)

    if not os.path.exists(file_path):
        # Remote VPS mode: proxy-stream directly from Synology NAS WebAPI with capped 206 windows
        return nas_manager.stream_file_webapi(
            file_path,
            range_header=request.headers.get('Range'),
            file_size=row.get('file_size')
        )

    return stream_video_range(file_path)

@app.route('/hls/<movie_id>/master.m3u8')
def hls_playlist(movie_id):
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT file_path FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
    finally:
        conn.close()
    if not row or not row['file_path']:
        return Response("Movie not found", status=404)

    start_sec = request.args.get('start', 0)
    m3u8_path, _ = hls_manager.get_or_start_hls(movie_id, row['file_path'], start_sec=start_sec)
    if not m3u8_path or not os.path.exists(m3u8_path):
        return Response("Playlist initializing, please wait...", status=503)

    try:
        with open(m3u8_path, 'r', encoding='utf-8', errors='ignore') as f:
            content = f.read()
    except Exception as e:
        return Response(f"Error reading playlist: {e}", status=500)

    resp = Response(content, mimetype='application/vnd.apple.mpegurl')
    resp.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    resp.headers['Access-Control-Allow-Origin'] = '*'
    resp.headers['X-Accel-Buffering'] = 'no'
    return resp

@app.route('/hls/<movie_id>/<segment_name>')
def hls_segment(movie_id, segment_name):
    seg_path = hls_manager.wait_for_segment(movie_id, segment_name, timeout=8.0)
    if not seg_path or not os.path.exists(seg_path):
        return Response("Segment not found", status=404)

    resp = send_file(seg_path, mimetype='video/mp2t')
    resp.headers['Access-Control-Allow-Origin'] = '*'
    resp.headers['Cache-Control'] = 'no-store'
    resp.headers['X-Accel-Buffering'] = 'no'
    return resp

@app.route('/api/preview-frame/<movie_id>')
def api_preview_frame(movie_id):
    t = request.args.get('t', 0)
    with _lib_cache_lock:
        file_path = _movie_path_cache.get(movie_id)

    if not file_path:
        conn = get_db()
        try:
            cursor = conn.cursor()
            cursor.execute("SELECT file_path FROM movies WHERE id = ?", (movie_id,))
            row = cursor.fetchone()
        finally:
            conn.close()
        if not row or not row['file_path']:
            return Response(status=404)
        file_path = row['file_path']
        with _lib_cache_lock:
            if len(_movie_path_cache) >= 500:
                _movie_path_cache.clear()
            _movie_path_cache[movie_id] = file_path

    frame_path = extract_preview_frame(movie_id, file_path, t)
    if not frame_path or not os.path.exists(frame_path):
        return Response(status=404)

    resp = send_file(frame_path, mimetype='image/jpeg')
    resp.headers['Cache-Control'] = 'public, max-age=86400'
    resp.headers['Access-Control-Allow-Origin'] = '*'
    return resp

@app.route('/api/hls/stop/<movie_id>', methods=['POST'])
def api_stop_hls(movie_id):
    hls_manager.stop_session(movie_id)
    return jsonify({"success": True})

@app.route('/download/<movie_id>')
def download_movie(movie_id):
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT file_path, file_name FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
    finally:
        conn.close()
    if not row or not row['file_path']:
        return Response("File not found", status=404)
    if not os.path.exists(row['file_path']):
        return nas_manager.stream_file_webapi(
            row['file_path'],
            range_header=request.headers.get('Range'),
            as_attachment=True,
            download_name=row['file_name']
        )
    return send_file(row['file_path'], as_attachment=True, download_name=row['file_name'])

@app.route('/poster/<movie_id>')
def movie_poster(movie_id):
    # Fast-path: serve cached local thumbnail directly without opening a DB connection
    safe_id = sanitize_id(movie_id)
    if safe_id:
        for suffix in (f"{safe_id}_custom.jpg", f"{safe_id}.jpg"):
            cached_path = os.path.join(THUMBNAILS_DIR, suffix)
            if os.path.exists(cached_path) and os.path.getsize(cached_path) > 0:
                return serve_cached_image(cached_path, 'image/jpeg', max_age=86400)

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT file_path, poster_path FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
    finally:
        conn.close()
    
    if not row:
        return Response("Poster not found", status=404)
        
    return get_or_generate_thumbnail(movie_id, row['file_path'], row['poster_path'])

@app.route('/subtitle/<movie_id>')
def movie_subtitle(movie_id):
    safe_id = sanitize_id(movie_id)
    cached_vtt = os.path.join(SUBTITLE_CACHE_DIR, f"{safe_id}.vtt") if safe_id else None
    if cached_vtt and os.path.exists(cached_vtt) and os.path.getsize(cached_vtt) > 50:
        try:
            with open(cached_vtt, 'r', encoding='utf-8', errors='ignore') as f:
                return Response(f.read(), mimetype='text/vtt; charset=utf-8')
        except Exception:
            pass

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT id, code, file_path, subtitle_path, extension, has_sub_thai FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
    finally:
        conn.close()
    
    if row:
        file_path = row['file_path'] or ''
        sub_path = row['subtitle_path']

        # 1. Direct recorded subtitle file (local or remote Synology WebAPI)
        if sub_path:
            if os.path.exists(sub_path):
                vtt = convert_srt_to_vtt(sub_path)
                return Response(vtt, mimetype='text/vtt; charset=utf-8')
            else:
                raw_sub = nas_manager.fetch_file_bytes_webapi(sub_path, max_bytes=4 * 1024 * 1024)
                if raw_sub:
                    vtt = convert_srt_bytes_to_vtt(raw_sub, os.path.splitext(sub_path)[1].lower())
                    if cached_vtt and len(vtt.strip()) > 20:
                        try:
                            with open(cached_vtt, 'w', encoding='utf-8') as f:
                                f.write(vtt)
                        except Exception:
                            pass
                    return Response(vtt, mimetype='text/vtt; charset=utf-8')

        # 2. Check adjacent files in the movie folder for .srt, .vtt, .ass (local or remote NAS)
        if file_path and os.path.exists(file_path):
            parent_dir = os.path.dirname(file_path)
            base_no_ext = os.path.splitext(os.path.basename(file_path))[0].lower()
            code_lower = (row['code'] or '').lower()
            
            try:
                for entry in os.listdir(parent_dir):
                    elower = entry.lower()
                    if elower.endswith(('.srt', '.vtt', '.ass', '.ssa')):
                        if (code_lower and code_lower in elower) or (base_no_ext and base_no_ext in elower) or 'sub' in elower or 'thai' in elower or 'ซับ' in elower:
                            found_sub = os.path.join(parent_dir, entry)
                            vtt = convert_srt_to_vtt(found_sub)
                            return Response(vtt, mimetype='text/vtt; charset=utf-8')
            except Exception:
                pass
        elif file_path:
            adj_syno = nas_manager.find_adjacent_subtitle_webapi(file_path, row['code'] or '')
            if adj_syno:
                raw_sub = nas_manager.fetch_file_bytes_webapi(adj_syno, max_bytes=4 * 1024 * 1024)
                if raw_sub:
                    vtt = convert_srt_bytes_to_vtt(raw_sub, os.path.splitext(adj_syno)[1].lower())
                    if cached_vtt and len(vtt.strip()) > 20:
                        try:
                            with open(cached_vtt, 'w', encoding='utf-8') as f:
                                f.write(vtt)
                        except Exception:
                            pass
                    return Response(vtt, mimetype='text/vtt; charset=utf-8')

        # 3. Embedded subtitle in container (.mkv, .mp4) — supports both local and remote NAS WebAPI
        ext = (row['extension'] or '').lower()
        if file_path and (ext in ['.mkv', '.mp4'] or row['has_sub_thai']):
            vtt = extract_embedded_subtitle_vtt(movie_id, file_path)
            if vtt and len(vtt.strip()) > 10:
                return Response(vtt, mimetype='text/vtt; charset=utf-8')

    return Response("WEBVTT\n\n", mimetype='text/vtt; charset=utf-8')

@app.route('/api/markers/<movie_id>', methods=['GET', 'POST', 'DELETE'])
def api_movie_markers(movie_id):
    uid = get_current_user_id()
    if request.method == 'GET':
        conn = get_db()
        try:
            cursor = conn.cursor()
            cursor.execute("SELECT * FROM scene_markers WHERE user_id = ? AND movie_id = ? ORDER BY time_sec ASC", (uid, movie_id))
            markers = [dict(r) for r in cursor.fetchall()]
        finally:
            conn.close()
        return jsonify({"markers": markers})

    if request.method == 'POST':
        data = request.get_json(silent=True) or {}
        try:
            time_sec = max(0.0, float(data.get('time_sec', 0) or 0))
        except (ValueError, TypeError):
            return jsonify({"success": False, "error": "Invalid time_sec"}), 400
        label = str(data.get('label') or '').strip()[:200]
        if not label:
            mm = int(time_sec // 60)
            ss = int(time_sec % 60)
            label = f"Scene {mm:02d}:{ss:02d}"
        try:
            with get_db() as conn:
                cursor = conn.cursor()
                cursor.execute("INSERT INTO scene_markers (user_id, movie_id, time_sec, label) VALUES (?, ?, ?, ?)", (uid, movie_id, time_sec, label))
                cursor.execute("SELECT * FROM scene_markers WHERE user_id = ? AND movie_id = ? ORDER BY time_sec ASC", (uid, movie_id))
                markers = [dict(r) for r in cursor.fetchall()]
        except pymysql.IntegrityError:
            return jsonify({"success": False, "error": "Movie not found"}), 404
        return jsonify({"success": True, "markers": markers})

    marker_id = safe_int(request.args.get('marker_id'), 0)
    with get_db() as conn:
        cursor = conn.cursor()
        if marker_id > 0:
            cursor.execute("DELETE FROM scene_markers WHERE id = ? AND user_id = ? AND movie_id = ?", (marker_id, uid, movie_id))
        cursor.execute("SELECT * FROM scene_markers WHERE user_id = ? AND movie_id = ? ORDER BY time_sec ASC", (uid, movie_id))
        markers = [dict(r) for r in cursor.fetchall()]
    return jsonify({"success": True, "markers": markers})

@app.route('/api/movie/<movie_id>/capture-poster', methods=['POST'])
def api_capture_poster(movie_id):
    """
    Set movie poster either by capturing a frame at timestamp_sec via FFmpeg
    or saving an uploaded base64 image from canvas/admin upload.
    """
    data = request.get_json(silent=True) or {}
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT file_path FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
    finally:
        conn.close()
    if not row:
        return jsonify({"success": False, "error": "Movie not found"}), 404

    safe_id = sanitize_id(movie_id)
    if not safe_id:
        return jsonify({"success": False, "error": "Invalid movie ID"}), 400

    if data.get("image_base64"):
        try:
            raw_b64 = str(data["image_base64"]).split(",")[-1]
            img_bytes = base64.b64decode(raw_b64, validate=True)
            if not img_bytes or len(img_bytes) > 10 * 1024 * 1024:
                return jsonify({"success": False, "error": "Invalid image size"}), 400
            target_path = os.path.join(THUMBNAILS_DIR, f"{safe_id}_custom.jpg")
            tmp_path = f"{target_path}.{threading.get_ident()}.tmp"
            try:
                with open(tmp_path, "wb") as f:
                    f.write(img_bytes)
                os.replace(tmp_path, target_path)
            finally:
                if os.path.exists(tmp_path):
                    try:
                        os.remove(tmp_path)
                    except OSError:
                        pass
            with get_db() as conn:
                conn.execute("UPDATE movies SET poster_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", (target_path, movie_id))
            return jsonify({"success": True, "poster_path": target_path})
        except Exception as e:
            return jsonify({"success": False, "error": str(e)}), 400

    try:
        timestamp_sec = max(0.0, float(data.get("timestamp_sec", 120) or 120))
    except (ValueError, TypeError):
        timestamp_sec = 120.0
    ok, result = capture_frame_to_thumbnail(movie_id, row["file_path"], timestamp_sec)
    if ok:
        # Remove any stale custom poster so the newly captured frame takes precedence
        custom_path = os.path.join(THUMBNAILS_DIR, f"{safe_id}_custom.jpg")
        if os.path.exists(custom_path):
            try:
                os.remove(custom_path)
            except OSError:
                pass
        with get_db() as conn:
            conn.execute("UPDATE movies SET poster_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", (result, movie_id))
        return jsonify({"success": True, "poster_path": result})
    return jsonify({"success": False, "error": result}), 400

@app.route('/api/history', methods=['GET', 'POST', 'DELETE'])
def api_history():
    uid = get_current_user_id()
    if request.method == 'POST':
        data = request.get_json(silent=True) or {}
        movie_id = data.get('movie_id')
        try:
            current_time = max(0.0, float(data.get('current_time', 0) or 0))
            duration = max(0.0, float(data.get('duration', 0) or 0))
        except (ValueError, TypeError):
            return jsonify({"success": False, "error": "Invalid time values"}), 400
        percent = (current_time / duration * 100) if duration > 0 else 0
        
        if movie_id:
            try:
                with get_db() as conn:
                    conn.execute("""
                    INSERT INTO watch_history (user_id, movie_id, `current_time`, duration, percent, last_watched)
                    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                    ON DUPLICATE KEY UPDATE
                        `current_time`=VALUES(`current_time`),
                        duration=VALUES(duration),
                        percent=VALUES(percent),
                        last_watched=CURRENT_TIMESTAMP
                    """, (uid, movie_id, current_time, duration, percent))
                _invalidate_user_lib_cache(uid)
            except pymysql.IntegrityError:
                return jsonify({"success": False, "error": "Movie not found"}), 404
        return jsonify({"success": True})

    if request.method == 'DELETE':
        movie_id = request.args.get('movie_id')
        with get_db() as conn:
            if movie_id:
                conn.execute("DELETE FROM watch_history WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
            else:
                conn.execute("DELETE FROM watch_history WHERE user_id = ?", (uid,))
        _invalidate_user_lib_cache(uid)
        return jsonify({"success": True, "message": "ล้างประวัติการรับชมทั้งหมดเรียบร้อยแล้ว"})

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        SELECT m.*, h.`current_time`, h.duration, h.percent, h.last_watched
        FROM watch_history h
        JOIN movies m ON h.movie_id = m.id
        WHERE h.user_id = ? AND h.percent > 1 AND COALESCE(m.is_hidden, 0) = 0
        ORDER BY h.last_watched DESC
        LIMIT 16
        """, (uid,))
        history_items = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()
    return jsonify({"history": history_items})

@app.route('/api/favorite', methods=['POST'])
def toggle_favorite():
    data = request.get_json(silent=True) or {}
    movie_id = data.get('movie_id')
    if not movie_id:
        return jsonify({"error": "movie_id required"}), 400
    uid = get_current_user_id()
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT 1 FROM favorites WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
            if cursor.fetchone():
                cursor.execute("DELETE FROM favorites WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
                is_fav = False
            else:
                cursor.execute("INSERT INTO favorites (user_id, movie_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE movie_id = movie_id", (uid, movie_id))
                is_fav = True
    except pymysql.IntegrityError:
        return jsonify({"success": False, "error": "Movie not found"}), 404
    _invalidate_user_lib_cache(uid)
    return jsonify({"success": True, "is_favorite": is_fav})

@app.route('/api/favorites')
def get_favorites():
    uid = get_current_user_id()
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        SELECT m.*, f.created_at as favorited_at, 1 as is_favorite
        FROM favorites f
        JOIN movies m ON f.movie_id = m.id
        WHERE f.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
        ORDER BY f.created_at DESC
        """, (uid,))
        favs = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()
    return jsonify({"favorites": favs})

# ==================== SAVED / WATCH LATER (INSTAGRAM-STYLE BOOKMARKS) ====================

@app.route('/api/save', methods=['POST'])
def toggle_save_clip():
    """1-Click Instagram-style Save for Later toggle"""
    data = request.get_json(silent=True) or {}
    movie_id = data.get('movie_id')
    if not movie_id:
        return jsonify({"error": "movie_id required"}), 400

    uid = get_current_user_id()
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT 1 FROM saved_clips WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
            if cursor.fetchone():
                cursor.execute("DELETE FROM saved_clips WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
                is_saved = False
                msg = "ลบออกจากรายการบันทึกแล้ว"
            else:
                cursor.execute("INSERT INTO saved_clips (user_id, movie_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE movie_id = movie_id", (uid, movie_id))
                is_saved = True
                msg = "🔖 บันทึกไว้ดูทีหลังแล้ว (Saved to Watch Later)"

            cursor.execute("SELECT COUNT(*) as count FROM saved_clips WHERE user_id = ?", (uid,))
            total_saved = (cursor.fetchone() or {}).get('count') or 0
    except pymysql.IntegrityError:
        return jsonify({"success": False, "error": "Movie not found"}), 404
    _invalidate_user_lib_cache(uid)

    return jsonify({"success": True, "is_saved": is_saved, "message": msg, "total_saved": total_saved})

@app.route('/api/saved')
def get_saved_clips():
    uid = get_current_user_id()
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        SELECT m.*, s.created_at as saved_at, 1 as is_saved,
               CASE WHEN f.movie_id IS NOT NULL THEN 1 ELSE 0 END as is_favorite,
               COALESCE(h.percent, 0) as watch_percent
        FROM saved_clips s
        JOIN movies m ON s.movie_id = m.id
        LEFT JOIN favorites f ON m.id = f.movie_id AND f.user_id = ?
        LEFT JOIN watch_history h ON m.id = h.movie_id AND h.user_id = ?
        WHERE s.user_id = ? AND COALESCE(m.is_hidden, 0) = 0
        ORDER BY s.created_at DESC
        """, (uid, uid, uid))
        saved = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()
    return jsonify({"saved_clips": saved, "total": len(saved)})


@app.route('/api/continue-watching')
def api_continue_watching():
    uid = get_current_user_id()
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        SELECT m.id, m.code, m.title, m.actress, m.quality, m.extension, m.file_date, m.duration_sec,
               h.`current_time`, h.duration, h.percent, h.last_watched
        FROM watch_history h
        JOIN movies m ON h.movie_id = m.id
        WHERE h.user_id = ? AND h.percent >= 1 AND h.percent <= 95 AND COALESCE(m.is_hidden, 0) = 0
        ORDER BY h.last_watched DESC
        LIMIT 12
        """, (uid,))
        rows = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()

    for item in rows:
        dur = item.get("duration") or item.get("duration_sec") or 0
        cur = item.get("current_time") or 0
        rem_sec = max(0, dur - cur)
        rem_m = int(rem_sec // 60)
        rem_h = int(rem_m // 60)
        if rem_h > 0:
            item["remaining_fmt"] = f"เหลืออีก {rem_h} ชม. {rem_m % 60} นาที"
        else:
            item["remaining_fmt"] = f"เหลืออีก {rem_m} นาที"
        item["current_fmt"] = f"{int(cur // 60):02d}:{int(cur % 60):02d}"

    return jsonify({"continue_watching": rows})

@app.route('/api/continue-watching/<movie_id>', methods=['DELETE'])
def api_dismiss_continue_watching(movie_id):
    uid = get_current_user_id()
    with get_db() as conn:
        conn.execute("DELETE FROM watch_history WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
    _invalidate_user_lib_cache(uid)
    return jsonify({"success": True})

# ==================== WATCH HISTORY MANAGEMENT ====================

@app.route('/api/history/<movie_id>', methods=['DELETE'])
def api_delete_history_item(movie_id):
    uid = get_current_user_id()
    with get_db() as conn:
        conn.execute("DELETE FROM watch_history WHERE user_id = ? AND movie_id = ?", (uid, movie_id))
    _invalidate_user_lib_cache(uid)
    return jsonify({"success": True, "message": "ลบออกจากประวัติแล้ว"})

# ==================== USER RATING & PRIVATE NOTES ====================

@app.route('/api/movie/<movie_id>/user-rating-note', methods=['POST'])
def api_movie_rating_note(movie_id):
    data = request.get_json(silent=True) or {}
    rating = data.get('rating')
    notes = data.get('notes')

    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT id FROM movies WHERE id = ?", (movie_id,))
        if not cursor.fetchone():
            return jsonify({"success": False, "error": "ไม่พบภาพยนตร์"}), 404

        updates = []
        params = []
        if rating is not None:
            try:
                r_val = max(0, min(5, int(rating)))
                updates.append("rating = ?")
                params.append(r_val)
            except (ValueError, TypeError):
                pass

        if notes is not None:
            updates.append("notes = ?")
            params.append(str(notes).strip())

        if updates:
            updates.append("updated_at = CURRENT_TIMESTAMP")
            params.append(movie_id)
            cursor.execute(f"UPDATE movies SET {', '.join(updates)} WHERE id = ?", params)

        cursor.execute("SELECT rating, notes FROM movies WHERE id = ?", (movie_id,))
        res = dict(cursor.fetchone() or {})
    return jsonify({"success": True, "rating": res.get("rating", 0), "notes": res.get("notes", "")})

# ==================== PLAYLISTS / USER COLLECTIONS ====================

@app.route('/api/playlists', methods=['GET', 'POST'])
def api_playlists():
    uid = get_current_user_id()
    if request.method == 'POST':
        data = request.get_json(silent=True) or {}
        title = str(data.get('title') or '').strip()[:200]
        desc = str(data.get('description') or '').strip()[:1000]
        if not title:
            return jsonify({"success": False, "error": "กรุณาระบุชื่อเพลย์ลิสต์"}), 400
        pid = hashlib.md5(f"{uid}_{title}_{time.time()}_{random.random()}".encode()).hexdigest()[:12]
        with get_db() as conn:
            conn.execute("INSERT INTO playlists (id, user_id, title, description) VALUES (?, ?, ?, ?)", (pid, uid, title, desc))
        return jsonify({"success": True, "playlist": {"id": pid, "title": title, "description": desc, "movie_count": 0}})

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        SELECT p.*,
               COUNT(pm.movie_id) as movie_count,
               MAX(pm.movie_id) as sample_movie_id
        FROM playlists p
        LEFT JOIN playlist_movies pm ON p.id = pm.playlist_id
        WHERE p.user_id = ?
        GROUP BY p.id
        ORDER BY p.updated_at DESC
        """, (uid,))
        playlists = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()
    return jsonify({"playlists": playlists, "total": len(playlists)})

@app.route('/api/playlists/<playlist_id>', methods=['DELETE'])
def api_delete_playlist(playlist_id):
    uid = get_current_user_id()
    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT 1 FROM playlists WHERE id = ? AND user_id = ?", (playlist_id, uid))
        if not cursor.fetchone():
            return jsonify({"success": False, "error": "ไม่พบเพลย์ลิสต์"}), 404
        cursor.execute("DELETE FROM playlist_movies WHERE playlist_id = ?", (playlist_id,))
        cursor.execute("DELETE FROM playlists WHERE id = ? AND user_id = ?", (playlist_id, uid))
    return jsonify({"success": True, "message": "ลบเพลย์ลิสต์เรียบร้อยแล้ว"})

@app.route('/api/playlists/<playlist_id>/toggle-movie', methods=['POST'])
def api_playlist_toggle_movie(playlist_id):
    uid = get_current_user_id()
    data = request.get_json(silent=True) or {}
    movie_id = data.get('movie_id')
    if not movie_id:
        return jsonify({"error": "movie_id required"}), 400

    try:
        with get_db() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT 1 FROM playlists WHERE id = ? AND user_id = ?", (playlist_id, uid))
            if not cursor.fetchone():
                return jsonify({"success": False, "error": "ไม่พบเพลย์ลิสต์"}), 404
            cursor.execute("SELECT 1 FROM playlist_movies WHERE playlist_id = ? AND movie_id = ?", (playlist_id, movie_id))
            if cursor.fetchone():
                cursor.execute("DELETE FROM playlist_movies WHERE playlist_id = ? AND movie_id = ?", (playlist_id, movie_id))
                is_in = False
                msg = "นำออกจากเพลย์ลิสต์แล้ว"
            else:
                cursor.execute("INSERT INTO playlist_movies (playlist_id, movie_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE movie_id = movie_id", (playlist_id, movie_id))
                cursor.execute("UPDATE playlists SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", (playlist_id,))
                is_in = True
                msg = "เพิ่มลงเพลย์ลิสต์สำเร็จ"

            cursor.execute("SELECT COUNT(*) as count FROM playlist_movies WHERE playlist_id = ?", (playlist_id,))
            cnt = (cursor.fetchone() or {}).get('count') or 0
    except pymysql.IntegrityError:
        return jsonify({"success": False, "error": "ไม่พบภาพยนตร์"}), 404
    return jsonify({"success": True, "is_in_playlist": is_in, "movie_count": cnt, "message": msg})

@app.route('/api/movie/<movie_id>/playlists')
def api_movie_playlists(movie_id):
    """Get all playlists with indicator whether movie_id is currently inside"""
    uid = get_current_user_id()
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        SELECT p.id, p.title, p.description,
               COUNT(all_pm.movie_id) as total_movies,
               CASE WHEN cur_pm.movie_id IS NOT NULL THEN 1 ELSE 0 END as has_movie
        FROM playlists p
        LEFT JOIN playlist_movies all_pm ON p.id = all_pm.playlist_id
        LEFT JOIN playlist_movies cur_pm ON p.id = cur_pm.playlist_id AND cur_pm.movie_id = ?
        WHERE p.user_id = ?
        GROUP BY p.id
        ORDER BY p.title ASC
        """, (movie_id, uid))
        rows = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()
    return jsonify({"playlists": rows})

# ==================== ADMIN STORAGE & HEALTH AUDIT APIS ====================

@app.route('/api/admin/storage-stats')
@admin_required
def api_admin_storage_stats():
    media_path = get_active_media_path()
    disk_info = {"total": 0, "used": 0, "free": 0, "percent_used": 0, "path": media_path}
    try:
        if media_path:
            check_target = media_path if os.path.exists(media_path) else os.path.dirname(media_path)
            if check_target and os.path.exists(check_target):
                usage = shutil.disk_usage(check_target)
                disk_info["total"] = usage.total
                disk_info["free"] = usage.free
                disk_info["used"] = usage.used
                disk_info["total_fmt"] = format_bytes(usage.total)
                disk_info["free_fmt"] = format_bytes(usage.free)
                disk_info["used_fmt"] = format_bytes(usage.used)
                disk_info["percent_used"] = round((usage.used / usage.total) * 100, 1) if usage.total > 0 else 0
    except Exception as e:
        disk_info["error"] = str(e)

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT COUNT(*) as count, SUM(file_size) as total_bytes FROM movies WHERE COALESCE(is_hidden, 0) = 0")
        m_stat = cursor.fetchone() or {}
        movie_count = m_stat.get('count') or 0
        movie_bytes = m_stat.get('total_bytes') or 0

        cursor.execute("SELECT COUNT(DISTINCT actress) as count FROM movies WHERE actress IS NOT NULL AND actress != '' AND actress != 'Unknown Actress'")
        actress_count = (cursor.fetchone() or {}).get('count') or 0
    finally:
        conn.close()

    return jsonify({
        "disk": disk_info,
        "movies_count": movie_count,
        "movies_size_fmt": format_bytes(movie_bytes),
        "actress_count": actress_count
    })

@app.route('/api/admin/tools/health-check')
@admin_required
def api_admin_health_check():
    conn = get_db()
    try:
        cursor = conn.cursor()

        # 1. Duplicate JAV codes across different files
        cursor.execute("""
        SELECT code, COUNT(*) as file_count, GROUP_CONCAT(file_name SEPARATOR ' || ') as files, GROUP_CONCAT(size_fmt SEPARATOR ' || ') as sizes
        FROM movies
        WHERE code IS NOT NULL AND code != '' AND COALESCE(is_hidden, 0) = 0
        GROUP BY code
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC, code ASC
        LIMIT 50
        """)
        duplicates = [dict(r) for r in cursor.fetchall()]
        if duplicates:
            dup_codes = [d['code'] for d in duplicates]
            placeholders = ','.join(['?'] * len(dup_codes))
            cursor.execute(f"""
            SELECT id, code, file_name, quality, size_fmt, file_size, rel_path
            FROM movies
            WHERE code IN ({placeholders}) AND COALESCE(is_hidden, 0) = 0
            ORDER BY file_size DESC
            """, dup_codes)
            items_by_code = {}
            for item in cursor.fetchall():
                items_by_code.setdefault(item['code'], []).append(dict(item))
            for d in duplicates:
                d['items'] = items_by_code.get(d['code'], [])

        # 2. Corrupt or zero-size files
        cursor.execute("""
        SELECT id, code, title, file_name, file_size, size_fmt, rel_path
        FROM movies
        WHERE (file_size IS NULL OR file_size < 1024) AND COALESCE(is_hidden, 0) = 0
        LIMIT 30
        """)
        zero_size = [dict(r) for r in cursor.fetchall()]

        # 3. Missing metadata
        cursor.execute("""
        SELECT COUNT(*) as count FROM movies WHERE (actress IS NULL OR actress = '' OR actress = 'Unknown Actress') AND COALESCE(is_hidden, 0) = 0
        """)
        no_actress_count = (cursor.fetchone() or {}).get('count') or 0
    finally:
        conn.close()

    return jsonify({
        "duplicate_codes_count": len(duplicates),
        "duplicates": duplicates,
        "zero_size_count": len(zero_size),
        "zero_size_files": zero_size,
        "missing_actress_count": no_actress_count
    })

# ==================== ADMIN & NAS MANAGEMENT API ====================

@app.route('/api/admin/nas-config', methods=['GET', 'POST'])
@admin_required
def api_admin_nas_config():
    if request.method == 'GET':
        cfg = nas_manager.get_safe_config()
        status = nas_manager.check_status()
        return jsonify({"config": cfg, "status": status})
    else:
        data = request.get_json(silent=True) or {}
        nas_manager.save_config(data)
        return jsonify({"success": True, "config": nas_manager.get_safe_config(), "status": nas_manager.check_status()})

@app.route('/api/admin/nas-test', methods=['POST'])
@admin_required
def api_admin_nas_test():
    """
    Test Synology DSM WebAPI credentials & list shared folders
    """
    data = request.get_json(silent=True) or {}
    otp_code = str(data.pop('otp_code', None) or '').strip() or None
    cfg = nas_manager.get_config()
    for k, v in data.items():
        if v is None:
            continue
        if k in ("nas_password", "nas_device_id"):
            s = str(v).strip()
            if not s or (set(s) <= {"•", "*"}):
                continue
        cfg[k] = v
    result = nas_manager.list_webapi_shares(cfg, otp_code=otp_code)
    if isinstance(result, dict) and "has_device_id" not in result:
        result["has_device_id"] = bool(nas_manager.get_config().get("nas_device_id"))
    return jsonify(result)

@app.route('/api/admin/nas-browse')
@admin_required
def api_admin_nas_browse():
    subpath = request.args.get('subpath', '').strip()
    return jsonify(nas_manager.browse_directory(subpath))

@app.route('/api/admin/movie/<movie_id>', methods=['PUT', 'DELETE'])
@admin_required
def api_admin_movie_edit(movie_id):
    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
        if not row:
            return jsonify({"success": False, "error": "ไม่พบข้อมูลภาพยนตร์"}), 404

        if request.method == 'PUT':
            data = request.get_json(silent=True) or {}
            def _s(field):
                val = data.get(field)
                return str(val if val is not None else (row[field] or "")).strip()

            code = _s("code")
            title = _s("title")
            actress = _s("actress")
            collection = _s("collection")
            quality = _s("quality")
            has_sub_thai = 1 if data.get("has_sub_thai", row["has_sub_thai"]) else 0
            is_uncensored = 1 if data.get("is_uncensored", row["is_uncensored"]) else 0
            is_hidden = 1 if data.get("is_hidden", row["is_hidden"]) else 0
            tags = _s("tags")
            notes = _s("notes")
            description = _s("description")
            studio = _s("studio")

            cursor.execute("""
            UPDATE movies SET
                code = ?, title = ?, actress = ?, collection = ?,
                quality = ?, has_sub_thai = ?, is_uncensored = ?,
                is_hidden = ?, tags = ?, notes = ?, description = ?, studio = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """, (code, title, actress, collection, quality, has_sub_thai, is_uncensored, is_hidden, tags, notes, description, studio, movie_id))
            cursor.execute("SELECT * FROM movies WHERE id = ?", (movie_id,))
            updated = dict(cursor.fetchone())
            invalidate_library_caches()
            return jsonify({"success": True, "movie": updated})

        delete_physical = request.args.get('delete_file', '0') == '1'
        file_path = row['file_path']
        if delete_physical and file_path and os.path.isfile(file_path):
            try:
                os.remove(file_path)
            except Exception as e:
                return jsonify({"success": False, "error": f"ไม่สามารถลบไฟล์จริงบน NAS ได้: {str(e)}"}), 500

        cursor.execute("DELETE FROM movies WHERE id = ?", (movie_id,))

    invalidate_library_caches()
    return jsonify({"success": True})

@app.route('/api/admin/movies/batch', methods=['POST'])
@admin_required
def api_admin_movies_batch():
    data = request.get_json(silent=True) or {}
    raw_ids = data.get("movie_ids", [])
    action = str(data.get("action") or "").strip()
    value = data.get("value", "")

    if not isinstance(raw_ids, list) or not action:
        return jsonify({"success": False, "error": "ข้อมูลไม่ครบถ้วน"}), 400
    movie_ids = list(dict.fromkeys(str(mid).strip() for mid in raw_ids if mid is not None and str(mid).strip()))
    if not movie_ids:
        return jsonify({"success": False, "error": "ข้อมูลไม่ครบถ้วน"}), 400

    valid_actions = {"set_actress", "set_collection", "set_sub_thai", "set_uncensored", "set_hidden", "delete_db"}
    if action not in valid_actions:
        return jsonify({"success": False, "error": "Unknown action"}), 400

    affected = 0
    with get_db() as conn:
        cursor = conn.cursor()
        for i in range(0, len(movie_ids), 200):
            chunk = movie_ids[i:i + 200]
            placeholders = ",".join(["?"] * len(chunk))
            if action == "set_actress":
                cursor.execute(f"UPDATE movies SET actress = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN ({placeholders})", [str(value).strip()] + chunk)
            elif action == "set_collection":
                cursor.execute(f"UPDATE movies SET collection = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN ({placeholders})", [str(value).strip()] + chunk)
            elif action == "set_sub_thai":
                cursor.execute(f"UPDATE movies SET has_sub_thai = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN ({placeholders})", [1 if value else 0] + chunk)
            elif action == "set_uncensored":
                cursor.execute(f"UPDATE movies SET is_uncensored = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN ({placeholders})", [1 if value else 0] + chunk)
            elif action == "set_hidden":
                cursor.execute(f"UPDATE movies SET is_hidden = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN ({placeholders})", [1 if value else 0] + chunk)
            elif action == "delete_db":
                cursor.execute(f"DELETE FROM movies WHERE id IN ({placeholders})", chunk)
            affected += cursor.rowcount

    invalidate_library_caches()
    return jsonify({"success": True, "affected": affected})

@app.route('/api/admin/actress/rename', methods=['POST'])
@admin_required
def api_admin_actress_rename():
    data = request.get_json(silent=True) or {}
    old_name = str(data.get("old_name") or "").strip()
    new_name = str(data.get("new_name") or "").strip()
    cover_movie_id = str(data.get("cover_movie_id") or "").strip()

    if not old_name or not new_name:
        return jsonify({"success": False, "error": "กรุณาระบุชื่อเดิมและชื่อใหม่"}), 400

    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("UPDATE movies SET actress = ?, updated_at = CURRENT_TIMESTAMP WHERE actress = ?", (new_name, old_name))
        affected = cursor.rowcount
        if cover_movie_id:
            cursor.execute("""
            INSERT INTO actress_profiles (name, cover_movie_id, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
            ON DUPLICATE KEY UPDATE cover_movie_id = VALUES(cover_movie_id), updated_at = CURRENT_TIMESTAMP
            """, (new_name, cover_movie_id))

    invalidate_library_caches()
    return jsonify({"success": True, "affected": affected})

@app.route('/api/admin/maintenance', methods=['POST'])
@admin_required
def api_admin_maintenance():
    data = request.get_json(silent=True) or {}
    task = data.get("task", "")

    if task == "clean_orphans":
        removed = clean_orphaned_movies()
        invalidate_library_caches()
        return jsonify({"success": True, "message": f"ตรวจสอบและลบรายการที่ไม่มีไฟล์อยู่จริงแล้ว {removed} รายการ"})
    elif task == "clear_thumb_cache":
        count = 0
        if os.path.exists(THUMBNAILS_DIR):
            for f in os.listdir(THUMBNAILS_DIR):
                fp = os.path.join(THUMBNAILS_DIR, f)
                if os.path.isfile(fp) and not f.endswith("_custom.jpg"):
                    try:
                        os.remove(fp)
                        count += 1
                    except Exception:
                        pass
        return jsonify({"success": True, "message": f"ล้างไฟล์แคชรูปภาพตัวอย่างแล้ว {count} ไฟล์"})
    elif task == "optimize_db":
        conn = get_db()
        try:
            conn.execute("OPTIMIZE TABLE movies, watch_history, favorites, saved_clips, scene_markers, actress_profiles, playlists, playlist_movies, settings")
            return jsonify({"success": True, "message": "จัดเรียงและปรับปรุงประสิทธิภาพฐานข้อมูล MySQL (OPTIMIZE TABLE) เรียบร้อยแล้ว"})
        except Exception as e:
            return jsonify({"success": False, "error": f"ไม่สามารถจัดเรียงฐานข้อมูลได้ในขณะนี้: {str(e)}"}), 500
        finally:
            conn.close()
    return jsonify({"success": False, "error": "ไม่พบคำสั่งที่ระบุ"}), 400

# ==================== JAV METADATA & SYNOPSIS API ====================

@app.route('/api/admin/metadata/fetch/<movie_id>', methods=['POST'])
@app.route('/api/movie/<movie_id>/fetch-metadata', methods=['POST'])
@admin_required
def api_fetch_single_metadata(movie_id):
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT id, code, title, file_name FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
    finally:
        conn.close()
    if not row:
        return jsonify({"success": False, "error": "Movie not found"}), 404

    code = row['code'] or extract_jav_code(row['title'] or row['file_name'])
    if not code:
        return jsonify({"success": False, "error": "ไม่สามารถระบุรหัส JAV Code เพื่อค้นหาได้"}), 400

    meta = fetch_metadata_for_code(code)
    if not meta:
        return jsonify({"success": False, "error": f"ไม่พบข้อมูลออนไลน์สำหรับรหัส {code}"}), 404

    update_movie_metadata(movie_id, meta)
    invalidate_library_caches()
    return jsonify({"success": True, "metadata": meta})

@app.route('/api/admin/metadata/batch-fetch', methods=['POST'])
@admin_required
def api_batch_fetch_metadata():
    if meta_fetch_state["is_fetching"]:
        return jsonify({
            "success": True,
            "status": "already_running",
            "message": "ระบบกำลังดึงข้อมูลอยู่แล้วในขณะนี้"
        }), 200
    data = request.get_json(silent=True) or {}
    limit = min(5000, max(1, safe_int(data.get('limit'), 1000)))
    start_batch_fetch_async(limit=limit)
    return jsonify({
        "success": True,
        "status": "started",
        "limit": limit,
        "message": "เริ่มค้นหาและดึงข้อมูลเรื่องย่อ JAV อัตโนมัติแล้ว"
    })

@app.route('/api/admin/metadata/stop', methods=['POST'])
@admin_required
def api_stop_batch_metadata():
    stop_batch_fetch()
    return jsonify({"success": True, "status": "stopping", "message": "ส่งคำสั่งหยุดการดึงข้อมูลแล้ว"})

@app.route('/api/admin/metadata/status')
@admin_required
def api_metadata_status():
    return jsonify(get_fetch_state())

# ==================== AUTO-SCAN SCHEDULER ROUTES ====================

@app.route('/api/admin/auto-scan/status')
@admin_required
def api_auto_scan_status():
    return jsonify(auto_scanner.get_status())

@app.route('/api/admin/auto-scan/config', methods=['POST'])
@admin_required
def api_auto_scan_config():
    data = request.get_json(silent=True) or {}
    enabled = bool(data.get('enabled', True))
    interval = min(1440, max(5, safe_int(data.get('interval_minutes'), 60)))
    res = auto_scanner.update_config(enabled, interval)
    return jsonify({"success": True, "config": res, "message": "บันทึกการตั้งค่าการสแกนอัตโนมัติเรียบร้อยแล้ว"})

@app.route('/api/admin/auto-scan/run-now', methods=['POST'])
@admin_required
def api_auto_scan_run_now():
    success, msg = auto_scanner.trigger_immediate_scan()
    return jsonify({"success": success, "message": msg})

@app.route('/api/scan', methods=['POST'])
@admin_required
def api_start_scan():
    if scan_state["is_scanning"]:
        return jsonify({"status": "already_running"}), 409
    invalidate_library_caches()
    start_scan_async()
    return jsonify({"status": "started"})

@app.route('/api/scan-status')
def api_scan_status():
    return jsonify(scan_state)

# ==================== DATABASE BACKUP & EXPORT/IMPORT ====================

@app.route('/api/admin/backup/download-db')
@admin_required
def api_admin_backup_download_db():
    ts = datetime.now().strftime('%Y%m%d_%H%M%S')
    tmp_dir = tempfile.gettempdir()
    backup_path = os.path.join(tmp_dir, f"jav_library_backup_{ts}_{threading.get_ident()}.sql")

    conn = get_db()
    tables = [
        "movies", "watch_history", "favorites", "saved_clips",
        "scene_markers", "actress_profiles", "playlists", "playlist_movies", "settings"
    ]
    try:
        cursor = conn.cursor()
        with open(backup_path, "w", encoding="utf-8") as f:
            f.write(f"-- Japan Cinema Hub MySQL Backup ({ts})\nSET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS=0;\n\n")
            for tbl in tables:
                cursor.execute(f"SHOW CREATE TABLE `{tbl}`")
                create_row = cursor.fetchone()
                if create_row:
                    create_sql = create_row.get("Create Table") or create_row[1]
                    f.write(f"DROP TABLE IF EXISTS `{tbl}`;\n{create_sql};\n\n")
                cursor.execute(f"SELECT * FROM `{tbl}`")
                rows = cursor.fetchall()
                if rows:
                    cols = list(rows[0].keys())
                    cols_sql = ", ".join(f"`{c}`" for c in cols)
                    for r in rows:
                        vals = [conn._conn.escape(r[c]) for c in cols]
                        f.write(f"INSERT INTO `{tbl}` ({cols_sql}) VALUES ({', '.join(vals)});\n")
                    f.write("\n")
            f.write("SET FOREIGN_KEY_CHECKS=1;\n")
    except Exception:
        if os.path.exists(backup_path):
            try:
                os.remove(backup_path)
            except OSError:
                pass
        raise
    finally:
        conn.close()

    def _stream_and_cleanup():
        try:
            with open(backup_path, "rb") as f:
                while True:
                    chunk = f.read(64 * 1024)
                    if not chunk:
                        break
                    yield chunk
        finally:
            try:
                if os.path.exists(backup_path):
                    os.remove(backup_path)
            except OSError:
                pass

    return Response(
        _stream_and_cleanup(),
        mimetype="application/sql",
        headers={"Content-Disposition": f"attachment; filename=jav_library_backup_{ts}.sql"}
    )

@app.route('/api/admin/backup/export-json')
@admin_required
def api_admin_backup_export_json():
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT user_id, movie_id, created_at FROM favorites")
        favorites = [dict(r) for r in cursor.fetchall()]
        cursor.execute("SELECT user_id, movie_id, created_at FROM saved_clips")
        saved_clips = [dict(r) for r in cursor.fetchall()]
        cursor.execute("SELECT id, user_id, title, description, cover_movie_id, created_at FROM playlists")
        playlists = [dict(r) for r in cursor.fetchall()]
        cursor.execute("SELECT playlist_id, movie_id, added_at FROM playlist_movies")
        playlist_movies = [dict(r) for r in cursor.fetchall()]
        cursor.execute("SELECT user_id, movie_id, time_sec, label, created_at FROM scene_markers")
        scene_markers = [dict(r) for r in cursor.fetchall()]
        cursor.execute("SELECT user_id, movie_id, `current_time`, duration, percent, last_watched FROM watch_history")
        watch_history = [dict(r) for r in cursor.fetchall()]
        cursor.execute("""
        SELECT id, rating, notes, tags, is_hidden
        FROM movies
        WHERE COALESCE(rating, 0) > 0 OR COALESCE(notes, '') != '' OR COALESCE(tags, '') != '' OR COALESCE(is_hidden, 0) = 1
        """)
        movie_user_meta = [dict(r) for r in cursor.fetchall()]
    finally:
        conn.close()

    payload = {
        "exported_at": datetime.now().isoformat(),
        "version": 1,
        "favorites": favorites,
        "saved_clips": saved_clips,
        "playlists": playlists,
        "playlist_movies": playlist_movies,
        "scene_markers": scene_markers,
        "watch_history": watch_history,
        "movie_user_meta": movie_user_meta
    }
    ts = datetime.now().strftime('%Y%m%d_%H%M%S')
    return Response(
        json.dumps(payload, ensure_ascii=False, indent=2, default=str),
        mimetype='application/json',
        headers={"Content-Disposition": f"attachment; filename=jav_userdata_backup_{ts}.json"}
    )

@app.route('/api/admin/backup/import-json', methods=['POST'])
@admin_required
def api_admin_backup_import_json():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"success": False, "error": "รูปแบบไฟล์ JSON ไม่ถูกต้อง"}), 400
    restored = {"favorites": 0, "saved_clips": 0, "playlists": 0, "scene_markers": 0, "watch_history": 0, "movie_user_meta": 0}
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            now_ts = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
            for f in (payload.get('favorites') if isinstance(payload.get('favorites'), list) else []):
                if isinstance(f, dict) and f.get('movie_id'):
                    cursor.execute("INSERT IGNORE INTO favorites (user_id, movie_id, created_at) VALUES (?, ?, ?)", (safe_int(f.get('user_id'), 1), f['movie_id'], f.get('created_at') or now_ts))
                    restored["favorites"] += 1
            for s in (payload.get('saved_clips') if isinstance(payload.get('saved_clips'), list) else []):
                if isinstance(s, dict) and s.get('movie_id'):
                    cursor.execute("INSERT IGNORE INTO saved_clips (user_id, movie_id, created_at) VALUES (?, ?, ?)", (safe_int(s.get('user_id'), 1), s['movie_id'], s.get('created_at') or now_ts))
                    restored["saved_clips"] += 1
            for p in (payload.get('playlists') if isinstance(payload.get('playlists'), list) else []):
                if isinstance(p, dict) and p.get('id') and p.get('title'):
                    cursor.execute(
                        "INSERT IGNORE INTO playlists (id, user_id, title, description, cover_movie_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                        (p['id'], safe_int(p.get('user_id'), 1), p['title'], p.get('description', ''), p.get('cover_movie_id', ''), p.get('created_at') or now_ts)
                    )
                    restored["playlists"] += 1
            for pm in (payload.get('playlist_movies') if isinstance(payload.get('playlist_movies'), list) else []):
                if isinstance(pm, dict) and pm.get('playlist_id') and pm.get('movie_id'):
                    cursor.execute("INSERT IGNORE INTO playlist_movies (playlist_id, movie_id, added_at) VALUES (?, ?, ?)", (pm['playlist_id'], pm['movie_id'], pm.get('added_at') or now_ts))
            for m in (payload.get('scene_markers') if isinstance(payload.get('scene_markers'), list) else []):
                if isinstance(m, dict) and m.get('movie_id') is not None and m.get('time_sec') is not None:
                    cursor.execute(
                        "INSERT INTO scene_markers (user_id, movie_id, time_sec, label, created_at) VALUES (?, ?, ?, ?, ?)",
                        (safe_int(m.get('user_id'), 1), m['movie_id'], float(m['time_sec']), m.get('label', ''), m.get('created_at') or now_ts)
                    )
                    restored["scene_markers"] += 1
            for wh in (payload.get('watch_history') if isinstance(payload.get('watch_history'), list) else []):
                if isinstance(wh, dict) and wh.get('movie_id'):
                    cursor.execute(
                        """
                        INSERT IGNORE INTO watch_history (user_id, movie_id, `current_time`, duration, percent, last_watched)
                        VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        (safe_int(wh.get('user_id'), 1), wh['movie_id'], float(wh.get('current_time') or 0), float(wh.get('duration') or 0), float(wh.get('percent') or 0), wh.get('last_watched') or now_ts)
                    )
                    restored["watch_history"] += 1
            for mm in (payload.get('movie_user_meta') if isinstance(payload.get('movie_user_meta'), list) else []):
                if isinstance(mm, dict) and mm.get('id'):
                    cursor.execute(
                        "UPDATE movies SET rating = ?, notes = ?, tags = ?, is_hidden = ? WHERE id = ?",
                        (safe_int(mm.get('rating'), 0), mm.get('notes', ''), mm.get('tags', ''), safe_int(mm.get('is_hidden'), 0), mm['id'])
                    )
                    restored["movie_user_meta"] += 1
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500
    invalidate_library_caches()
    return jsonify({"success": True, "restored": restored, "message": "นำเข้าข้อมูลสำรองเรียบร้อยแล้ว"})

def get_local_ip():
    """Detect the actual LAN IP address of this machine"""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(('192.168.0.19', 80))
            return s.getsockname()[0]
    except Exception:
        return '192.168.0.35'

if __name__ == '__main__':
    conn = get_db()
    try:
        c = conn.cursor()
        c.execute("SELECT COUNT(*) FROM movies")
        row = c.fetchone()
        count = int(row[0]) if row else 0
    finally:
        conn.close()
    
    if count == 0:
        print("Empty library detected, starting initial scan...")
        start_scan_async()
        
    local_ip = get_local_ip()

    try:
        from waitress import serve as waitress_serve
        use_waitress = True
    except ImportError:
        from werkzeug.serving import run_simple
        use_waitress = False

    # Start secondary port (8088) in a daemon thread so existing bookmarks/links work
    def run_alt_port():
        try:
            if use_waitress:
                waitress_serve(app, host=SERVER_HOST, port=SERVER_ALT_PORT, threads=32, connection_limit=256, backlog=256, channel_timeout=120)
            else:
                run_simple(SERVER_HOST, SERVER_ALT_PORT, app, threaded=True)
        except Exception:
            pass

    if SERVER_ALT_PORT and int(SERVER_ALT_PORT) > 0:
        t_alt = threading.Thread(target=run_alt_port, daemon=True)
        t_alt.start()

    print("=" * 60)
    print("  🎬 Synology 18+ Cinema Hub Web Application")
    print(f"  🚀 Server Engine:        {'Waitress Production WSGI (32 threads)' if use_waitress else 'Werkzeug Dev'}")
    print(f"  📡 เครื่องเซิร์ฟเวอร์ IP: {local_ip}")
    print(f"  👉 ใช้งานผ่านมือถือ/คอมฯ: http://{local_ip}:{SERVER_PORT}/")
    print(f"  ⚙️  ระบบจัดการแอดมิน:     http://{local_ip}:{SERVER_PORT}/admin")
    print(f"  📂 Synology NAS DSM:     {SYNOLOGY_NAS_URL}")
    print("=" * 60)

    try:
        if use_waitress:
            waitress_serve(app, host=SERVER_HOST, port=SERVER_PORT, threads=32, connection_limit=256, backlog=256, channel_timeout=120)
        else:
            run_simple(SERVER_HOST, SERVER_PORT, app, threaded=True)
    except Exception as e:
        print(f"Notice: Port {SERVER_PORT} unavailable ({e}), falling back to {SERVER_ALT_PORT}...")
        if use_waitress:
            waitress_serve(app, host=SERVER_HOST, port=SERVER_ALT_PORT, threads=32, connection_limit=256, backlog=256, channel_timeout=120)
        else:
            app.run(host=SERVER_HOST, port=SERVER_ALT_PORT, debug=False, threaded=True)
