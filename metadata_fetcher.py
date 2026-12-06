import sys
if sys.platform == 'win32':
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

import re
import ssl
import time
import threading
import urllib.request
import urllib.parse
from bs4 import BeautifulSoup
from database import get_db

_SSL_CTX = ssl._create_unverified_context()

meta_fetch_state = {
    "is_fetching": False,
    "running": False,
    "total": 0,
    "current": 0,
    "processed": 0,
    "current_code": "",
    "success": 0,
    "success_count": 0,
    "failed": 0,
    "last_log": "",
    "logs": []
}

_meta_lock = threading.Lock()
_stop_event = threading.Event()

def log_fetch(msg):
    ts = time.strftime("%H:%M:%S")
    entry = f"[{ts}] {msg}"
    print(entry)
    with _meta_lock:
        meta_fetch_state["last_log"] = msg
        meta_fetch_state["logs"].append(entry)
        if len(meta_fetch_state["logs"]) > 50:
            meta_fetch_state["logs"].pop(0)

def get_fetch_state():
    with _meta_lock:
        snapshot = dict(meta_fetch_state)
        snapshot["logs"] = list(meta_fetch_state["logs"])
        return snapshot

def extract_jav_code(raw_text):
    if not raw_text:
        return ""
    # Standard JAV patterns like SSIS-064, ABP-853, MIDV085, START_894, FC2-PPV-123456
    fc2 = re.search(r'FC2[-_ ]?PPV[-_ ]?(\d{4,8})', raw_text, re.IGNORECASE)
    if fc2:
        return f"FC2-PPV-{fc2.group(1)}"

    match = re.search(r'([A-Za-z]{2,6})[\s_\-]?(\d{2,5})', raw_text)
    if match:
        prefix = match.group(1).upper()
        num = match.group(2)
        # Avoid false positives like 1080P, 720P, H264, MP4
        if prefix in ['MP', 'MKV', 'FHD', 'UHD', 'HEVC', 'AAC', 'X264', 'H264', 'H265', 'PRO']:
            return ""
        return f"{prefix}-{num}"
    return ""

def fetch_metadata_for_code(code):
    """
    Search and fetch rich metadata (Title, Description/Synopsis, Studio/Maker, Release Date, Director, Series, Tags)
    using JavDB and JavGuru.
    """
    if not code:
        return None

    norm_code = extract_jav_code(code) or code.upper()
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9,ja;q=0.8,th;q=0.7',
        'Cookie': 'over18=1; locale=en'
    }

    result = {
        "code": norm_code,
        "title": "",
        "description": "",
        "studio": "",
        "release_date": "",
        "director": "",
        "series": "",
        "actress": "",
        "tags": ""
    }

    # 1. Fetch from JavDB (Maker, Release Date, Director, Series, Tags, Japanese Title)
    code_clean = re.sub(r'[^a-z0-9]', '', norm_code.lower())
    try:
        search_url = f"https://javdb.com/search?q={urllib.parse.quote(norm_code)}&f=all"
        req = urllib.request.Request(search_url, headers=headers)
        with urllib.request.urlopen(req, timeout=10, context=_SSL_CTX) as res:
            soup = BeautifulSoup(res.read().decode('utf-8', errors='replace'), 'html.parser')
            detail_link = None
            for item in soup.find_all('div', class_='item'):
                link = item.find('a')
                if link and link.get('href') and '/v/' in link.get('href'):
                    # Check if code matches
                    item_title = (link.get('title') or '') + " " + item.get_text()
                    item_clean = re.sub(r'[^a-z0-9]', '', item_title.lower())
                    if code_clean and code_clean in item_clean:
                        detail_link = "https://javdb.com" + link.get('href')
                        break

            if detail_link:
                req_detail = urllib.request.Request(detail_link, headers=headers)
                with urllib.request.urlopen(req_detail, timeout=10, context=_SSL_CTX) as res_detail:
                    dsoup = BeautifulSoup(res_detail.read().decode('utf-8', errors='replace'), 'html.parser')
                    t_el = dsoup.find('strong', class_='current-title')
                    if t_el:
                        result["title"] = t_el.get_text(strip=True)

                    for panel in dsoup.find_all('div', class_='panel-block'):
                        p_text = panel.get_text(" ", strip=True)
                        if "Released Date:" in p_text:
                            m = re.search(r'Released Date:\s*([\d\-]+)', p_text)
                            if m: result["release_date"] = m.group(1).strip()
                        elif "Director:" in p_text:
                            result["director"] = p_text.replace("Director:", "").strip()
                        elif "Maker:" in p_text:
                            result["studio"] = p_text.replace("Maker:", "").strip()
                        elif "Series:" in p_text:
                            result["series"] = p_text.replace("Series:", "").strip()
                        elif "Tags:" in p_text:
                            tags_clean = [t.strip() for t in p_text.replace("Tags:", "").split(',') if t.strip()]
                            result["tags"] = ", ".join(tags_clean)
                        elif "Actor(s):" in p_text:
                            actors_clean = [a.strip() for a in p_text.replace("Actor(s):", "").split(',') if a.strip()]
                            if actors_clean:
                                result["actress"] = actors_clean[0]
    except Exception as e:
        log_fetch(f"JavDB query notice for {norm_code}: {e}")

    # 2. Fetch from JavGuru (English Translated Title & Synopsis / Description)
    try:
        guru_url = f"https://jav.guru/?s={urllib.parse.quote(norm_code)}"
        req_guru = urllib.request.Request(guru_url, headers=headers)
        with urllib.request.urlopen(req_guru, timeout=10, context=_SSL_CTX) as res_guru:
            gsoup = BeautifulSoup(res_guru.read().decode('utf-8', errors='replace'), 'html.parser')
            for art in gsoup.find_all('div', class_='inside-article'):
                h2 = art.find('h2')
                if h2:
                    eng_title = h2.get_text(strip=True)
                    art_clean = re.sub(r'[^a-z0-9]', '', eng_title.lower())
                    if code_clean and code_clean in art_clean:
                        # Clean code prefix from title
                        clean_eng = re.sub(r'^\[.*?\]\s*', '', eng_title).strip()
                        if clean_eng and len(clean_eng) > 5:
                            result["description"] = clean_eng
                            if not result["title"]:
                                result["title"] = eng_title
                        break
    except Exception as e:
        log_fetch(f"JavGuru query notice for {norm_code}: {e}")

    # If description is still empty, synthesize an informative synopsis from Title, Studio, and Tags
    if not result["description"] and (result["title"] or result["studio"] or result["tags"]):
        parts = []
        if result["studio"]:
            parts.append(f"ผลงานจากค่าย {result['studio']}")
        if result["series"]:
            parts.append(f"ซีรีส์: {result['series']}")
        if result["tags"]:
            parts.append(f"หมวดหมู่: {result['tags']}")
        if result["title"]:
            parts.append(f"ชื่อเรื่อง: {result['title']}")
        result["description"] = " • ".join(parts)

    has_data = any([result["title"], result["description"], result["studio"], result["tags"], result["release_date"]])
    return result if has_data else None

def update_movie_metadata(movie_id, meta):
    """Save fetched metadata into MySQL database"""
    if not movie_id or not meta:
        return False

    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT title, code FROM movies WHERE id = ?", (movie_id,))
        row = cursor.fetchone()
        if not row:
            return False

        fields = []
        params = []
        for col in ("description", "studio", "release_date", "director", "series", "tags"):
            if meta.get(col):
                fields.append(f"{col} = ?")
                params.append(meta[col])

        if meta.get("title"):
            existing_title = row.get("title") or ""
            existing_code = row.get("code") or ""
            if existing_title == existing_code or len(existing_title) < len(meta["title"]):
                fields.append("title = ?")
                params.append(meta["title"])

        fields.append("meta_fetched = 1")
        fields.append("updated_at = CURRENT_TIMESTAMP")

        code = row.get("code")
        if code:
            sql = f"UPDATE movies SET {', '.join(fields)} WHERE code = ? OR id = ?"
            params.extend([code, movie_id])
        else:
            sql = f"UPDATE movies SET {', '.join(fields)} WHERE id = ?"
            params.append(movie_id)

        cursor.execute(sql, params)
    return True

def run_batch_fetch_thread(limit=1000):
    try:
        conn = get_db()
        try:
            cursor = conn.cursor()
            # Find movies with valid code that haven't fetched metadata yet (newest first)
            cursor.execute("""
            SELECT id, code, title, file_name 
            FROM movies 
            WHERE (code != '' AND code IS NOT NULL) AND (COALESCE(meta_fetched, 0) = 0 OR COALESCE(description, '') = '')
            ORDER BY COALESCE(file_mtime, 0) DESC
            LIMIT ?
            """, (limit,))
            rows = [dict(r) for r in cursor.fetchall()]
        finally:
            conn.close()

        meta_fetch_state["total"] = len(rows)
        meta_fetch_state["current"] = 0
        meta_fetch_state["processed"] = 0
        log_fetch(f"เริ่มดึงข้อมูล Description จากอินเทอร์เน็ตจำนวน {len(rows)} เรื่อง...")

        for row in rows:
            if not meta_fetch_state["is_fetching"] or _stop_event.is_set():
                log_fetch("การดึงข้อมูลถูกยกเลิกโดยผู้ใช้")
                break

            meta_fetch_state["current"] += 1
            meta_fetch_state["processed"] = meta_fetch_state["current"]
            code = row.get("code") or extract_jav_code(row.get("title") or row.get("file_name"))
            meta_fetch_state["current_code"] = code

            if not code:
                meta_fetch_state["failed"] += 1
                continue

            try:
                meta = fetch_metadata_for_code(code)
                if meta:
                    update_movie_metadata(row["id"], meta)
                    meta_fetch_state["success"] += 1
                    meta_fetch_state["success_count"] = meta_fetch_state["success"]
                    log_fetch(f"[{meta_fetch_state['current']}/{meta_fetch_state['total']}] สำเร็จ: {code} ({meta.get('studio', '')})")
                else:
                    meta_fetch_state["failed"] += 1
                    log_fetch(f"[{meta_fetch_state['current']}/{meta_fetch_state['total']}] ไม่พบข้อมูล: {code}")
            except Exception as e:
                meta_fetch_state["failed"] += 1
                log_fetch(f"[{meta_fetch_state['current']}/{meta_fetch_state['total']}] ข้อผิดพลาด {code}: {e}")

            # Polite interruptible delay to prevent rate limiting
            if _stop_event.wait(1.0):
                log_fetch("การดึงข้อมูลถูกยกเลิกโดยผู้ใช้")
                break
    except Exception as e:
        log_fetch(f"เกิดข้อผิดพลาดในการดึงข้อมูล: {e}")
    finally:
        meta_fetch_state["is_fetching"] = False
        meta_fetch_state["running"] = False
        log_fetch(f"เสร็จสิ้นการดึงข้อมูล: สำเร็จ {meta_fetch_state['success']} เรื่อง, ไม่พบ {meta_fetch_state['failed']} เรื่อง")

def start_batch_fetch_async(limit=1000):
    with _meta_lock:
        if meta_fetch_state["is_fetching"]:
            return False
        _stop_event.clear()
        meta_fetch_state["is_fetching"] = True
        meta_fetch_state["running"] = True
        meta_fetch_state["success"] = 0
        meta_fetch_state["success_count"] = 0
        meta_fetch_state["failed"] = 0
    t = threading.Thread(target=run_batch_fetch_thread, args=(limit,), daemon=True)
    t.start()
    return True

def stop_batch_fetch():
    _stop_event.set()
    meta_fetch_state["is_fetching"] = False
    meta_fetch_state["running"] = False
