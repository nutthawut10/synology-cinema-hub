import sys
if sys.platform == 'win32':
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

import os
import re
import hashlib
import time
import threading
from config import (
    VIDEO_EXTENSIONS, IMAGE_EXTENSIONS, SUBTITLE_EXTENSIONS
)
from database import save_movies_batch, set_setting, get_db
from nas_connector import nas_manager

KNOWN_ACTRESSES = [
    "Aika Yumeno", "Mei Itsukaichi", "Sakura Miura", "Shoko Takahashi",
    "Remu Suzumori", "Riri Nanatsumori", "Saeko Matsushita", "Yuna Hayashi",
    "Yuka Miyoshi", "Yotsuha Kominato", "Tiny Yajie",
    "Eimi Fukada", "Yua Mikami", "Kana Momonogi", "Tsukasa Aoi",
    "Arina Hashimoto", "Karen Kaede", "Minami Aizawa", "Rion",
    "Suzu Honjo", "Akari Mitani", "Hibiki Otsuki", "Julia",
    "Rui Kiriyama", "Tsubomi", "Meguri", "Ai Uehara",
    "Maria Ozawa", "Sola Aoi", "Asuka Kirara", "Hatano Yui",
    "Yuna Hasegawa", "Aya Sasakura", "Komatsu Sora", "Iroha Hakata",
    "Hana Kuraki", "Rei Kamiki", "Rea Maruishi", "Tsumugi Akari",
    "Miyu Otori", "Nene Yoshitaka", "Moe Amatsuka", "Ruisa Totsuki",
    "Hinako Mori", "Mayuki Ito", "Saika Kawakita",
    "Mayu Okamoto", "Momo Sakura", "Miru", "Nao Jinguji",
    "Riho Fujimori", "Mina Kitano", "Julie", "Ai Hongo"
]

_KNOWN_ACTRESS_PATTERNS = [
    (actress, re.compile(r'(?<![A-Za-z])' + re.escape(actress) + r'(?![A-Za-z])', re.IGNORECASE))
    for actress in KNOWN_ACTRESSES
]

THAI_ACTRESS_MAP = {
    "สึซุ ฮอนโจ": "Suzu Honjo",
    "เอมิ ฟูกาดะ": "Eimi Fukada",
    "เรมุ ซูสุโมริ": "Remu Suzumori",
    "ริริ นานัตสึโมริ": "Riri Nanatsumori",
    "ยูกะ มิโยชิ": "Yuka Miyoshi",
    "ซาเอโกะ มัตสึชิตะ": "Saeko Matsushita",
    "ไอกะ ยูเมโนะ": "Aika Yumeno",
    "ซากุระ มิอุระ": "Sakura Miura",
    "โชโกะ ทาคาฮาชิ": "Shoko Takahashi",
    "ยูอะ มิคามิ": "Yua Mikami",
    "ยูนะ ฮาเซงาวะ": "Yuna Hasegawa",
    "อายะ ซาซาคุระ": "Aya Sasakura",
    "ฮากาตะ อิโรฮะ": "Iroha Hakata",
    "ฮานะ คุรากิ": "Hana Kuraki",
    "เรอิ คามิกิ": "Rei Kamiki",
    "เรอะ มารุอิชิ": "Rea Maruishi",
    "โยตซุฮะ โคมินาโตะ": "Yotsuha Kominato",
}

NON_NAME_WORDS = {
    "full", "fhd", "sub", "thai", "subthai", "jav", "av", "mkv", "mp4",
    "married", "woman", "with", "cup", "tits", "and", "perfect", "body",
    "best", "friends", "set", "new", "collection", "pack", "series",
    "nude", "model", "ntr", "virgin", "boy", "chases", "mother", "sister",
    "laws", "unsuspecting", "bra", "sexy", "wet", "hair", "alice", "japan",
    "ideapocket", "attackers", "madonna", "faleno", "premium", "unmasked",
    "version", "obscene", "real", "document", "closely", "fixed", "school"
}

scan_state = {
    "is_scanning": False,
    "total_found": 0,
    "current_file": "",
    "status": "idle",
    "error": None,
    "progress_percent": 0
}

def format_size(bytes_size):
    if bytes_size < 1024:
        return f"{bytes_size} B"
    elif bytes_size < 1024 ** 2:
        return f"{bytes_size / 1024:.1f} KB"
    elif bytes_size < 1024 ** 3:
        return f"{bytes_size / (1024 ** 2):.1f} MB"
    else:
        return f"{bytes_size / (1024 ** 3):.2f} GB"

def get_active_media_path():
    return nas_manager.get_active_local_path()

def extract_code(text):
    if not text:
        return ""
    m = re.search(r'([A-Za-z]{2,8}[-_]\d{3,5})', text)
    if m:
        return m.group(1).upper().replace('_', '-')
    m2 = re.search(r'\b([A-Za-z]{2,6})\s+(\d{3,5})\b', text)
    if m2 and m2.group(1).lower() not in {'set', 'new', 'fhd', 'mkv', 'mp4'}:
        return f"{m2.group(1).upper()}-{m2.group(2)}"
    return ""

def extract_actress(rel_path, folder_name, file_name):
    full_string = f"{rel_path} {folder_name} {file_name}"

    # Normalize common variants
    if re.search(r'Tsumugi\s+A[gk]ari', full_string, re.IGNORECASE):
        return "Tsumugi Akari"
    if re.search(r'(Ruisa\s+Totsuki|Totsuki\s+Ruisa)', full_string, re.IGNORECASE):
        return "Ruisa Totsuki"
    if re.search(r'Yotsuha\s+Kom[io]nato', full_string, re.IGNORECASE):
        return "Yotsuha Kominato"
    if re.search(r'(Yumeno\s+Aika|Yumeo\s+Aika|Yumino\s+Aika)', full_string, re.IGNORECASE):
        return "Aika Yumeno"
    if re.search(r'Mai?yuki\s+Ito', full_string, re.IGNORECASE):
        return "Mayuki Ito"

    for actress, pattern in _KNOWN_ACTRESS_PATTERNS:
        if pattern.search(full_string):
            return actress

    for th_name, en_name in THAI_ACTRESS_MAP.items():
        if th_name in full_string:
            return en_name

    # Smart pattern: "ซับไทย FirstName LastName" or "CODE FirstName LastName"
    for candidate_match in re.finditer(r'(?:ซับไทย|นำแสดงโดย|[A-Z]{2,7}-\d{3,5}[\s._-]+)\s*([A-Z][a-z]{2,14})\s+([A-Z][a-z]{2,14})', full_string):
        w1, w2 = candidate_match.group(1), candidate_match.group(2)
        if w1.lower() not in NON_NAME_WORDS and w2.lower() not in NON_NAME_WORDS:
            return f"{w1} {w2}"
            
    parts = rel_path.replace('\\', '/').split('/')
    if len(parts) > 1:
        top_folder = parts[0].strip()
        if not re.match(r'^(set\s*\d+|new\s*\d+)$', top_folder, re.IGNORECASE):
            clean_top = re.sub(r'\[.*?\]|\(.*?\)', '', top_folder).strip()
            if clean_top and len(clean_top) > 2:
                return clean_top
                
    return "Unknown Actress"

def extract_collection(rel_path):
    parts = rel_path.replace('\\', '/').split('/')
    if parts:
        top_name = parts[0].strip()
        m = re.match(r'^(Set\s*\d+)', top_name, re.IGNORECASE)
        if m:
            num = re.search(r'\d+', m.group(1)).group(0)
            return f"Set {num}"
        if re.match(r'^New\s*\d+', top_name, re.IGNORECASE):
            return "New Release"
        return top_name
    return "Others"

def parse_metadata(base_dir, root, file_name):
    full_path = os.path.join(root, file_name)
    rel_path = os.path.relpath(full_path, base_dir)
    folder_name = os.path.basename(root)
    
    try:
        st = os.stat(full_path)
        file_size = st.st_size
        file_mtime = max(st.st_mtime, st.st_ctime)
    except OSError:
        file_size = 0
        file_mtime = time.time()
    file_date = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(file_mtime))
    
    extension = os.path.splitext(file_name)[1].lower()
    combined = f"{rel_path} {folder_name} {file_name}"
    
    code = extract_code(file_name)
    if not code:
        code = extract_code(folder_name)
    if not code:
        code = extract_code(rel_path)
        
    actress = extract_actress(rel_path, folder_name, file_name)
    collection = extract_collection(rel_path)
    
    title = os.path.splitext(file_name)[0]
    clean_title = re.sub(r'(@[A-Za-z0-9_-]+|\[.*?\]|\(.*?\))', '', title).strip()
    clean_title = re.sub(r'^\d+\)\s*', '', clean_title).strip()
    if len(clean_title) <= 14 and len(folder_name) > len(clean_title):
        parent_dir_name = os.path.basename(os.path.dirname(root))
        candidate_folder = parent_dir_name if (len(parent_dir_name) > len(folder_name) and parent_dir_name.lower() not in ['japan', 'set 10', 'set 1', 'new 1']) else folder_name
        clean_folder = re.sub(r'(@[A-Za-z0-9_-]+)', '', candidate_folder).strip()
        if len(clean_folder) > 4:
            clean_title = clean_folder
            
    if not clean_title or len(clean_title) < 4:
        clean_title = f"{code} - {actress}" if code else folder_name
        
    has_sub_thai = bool(re.search(r'(sub[\s_\-]?thai|ซับไทย|บรรยายไทย|พากย์ไทย|subthai|fhdth)', combined, re.IGNORECASE))
    is_uncensored = bool(re.search(r'(demosaic|ลบเซ็น|ลดเซ็น|ลบเซน|ลดเซน|อันเซ็น|อันเซน|ไร้เซ็น|uncensored|unsen|unmasked|\bunc\b|-uc\b|-umr\b|no\s*cen)', combined, re.IGNORECASE))
    
    # Accurate Quality Detection (Full HD vs HD vs 4K vs SD)
    # Check filename first (more specific than parent folder name)
    fn_lower = file_name.lower()
    if re.search(r'(4k|2160p|uhd)', fn_lower):
        quality = "4K Ultra HD"
    elif re.search(r'(1080p|1080i|\bfhd\b|full[\s_\-]?hd)', fn_lower):
        quality = "1080p FHD"
    elif re.search(r'(720p|\bhd\b|hq)', fn_lower):
        quality = "720p HD"
    elif re.search(r'(4k|2160p|uhd)', combined, re.IGNORECASE):
        quality = "4K Ultra HD"
    elif re.search(r'(1080p|1080i|\bfhd\b|full[\s_\-]?hd)', combined, re.IGNORECASE):
        quality = "1080p FHD"
    elif re.search(r'(720p|\bhd\b|hq)', combined, re.IGNORECASE):
        quality = "720p HD"
    elif file_size >= 3 * 1024 * 1024 * 1024:
        quality = "1080p FHD"
    elif file_size >= 1200 * 1024 * 1024:
        quality = "720p HD"
    else:
        quality = "SD"
        
    movie_id = hashlib.md5(rel_path.encode('utf-8', errors='ignore')).hexdigest()[:16]
    
    return {
        "id": movie_id,
        "code": code,
        "title": clean_title,
        "actress": actress,
        "collection": collection,
        "folder_name": folder_name,
        "file_path": full_path,
        "rel_path": rel_path,
        "file_name": file_name,
        "file_size": file_size,
        "size_fmt": format_size(file_size),
        "extension": extension,
        "quality": quality,
        "has_sub_thai": has_sub_thai,
        "is_uncensored": is_uncensored,
        "poster_path": None,
        "subtitle_path": None,
        "file_mtime": file_mtime,
        "file_date": file_date
    }

_scan_lock = threading.Lock()

def run_library_scan():
    global scan_state
    with _scan_lock:
        if scan_state["is_scanning"]:
            return False
        scan_state["is_scanning"] = True
    scan_state["status"] = "indexing"
    scan_state["error"] = None
    scan_state["total_found"] = 0
    scan_state["progress_percent"] = 0
    
    base_dir = get_active_media_path()
    if not base_dir or not os.path.exists(base_dir):
        scan_state["is_scanning"] = False
        scan_state["status"] = "error"
        scan_state["error"] = f"Directory not found: {base_dir}"
        return False

    try:
        image_by_code = {}
        image_by_folder = {}
        sub_by_folder = {}
        all_video_files = []
        
        for root, dirs, files in os.walk(base_dir):
            folder_imgs = []
            folder_subs = []
            
            for f in files:
                ext = os.path.splitext(f)[1].lower()
                fpath = os.path.join(root, f)
                
                if ext in IMAGE_EXTENSIONS:
                    folder_imgs.append(fpath)
                    code = extract_code(f)
                    if code:
                        try:
                            new_sz = os.path.getsize(fpath)
                            old_sz = os.path.getsize(image_by_code[code]) if code in image_by_code else -1
                            if new_sz > old_sz:
                                image_by_code[code] = fpath
                        except OSError:
                            pass
                            
                elif ext in SUBTITLE_EXTENSIONS:
                    folder_subs.append(fpath)
                    
                elif ext in VIDEO_EXTENSIONS:
                    all_video_files.append((root, f))
                    
            if folder_imgs:
                image_by_folder[root] = folder_imgs
            if folder_subs:
                sub_by_folder[root] = folder_subs
                
        total_count = len(all_video_files)
        scan_state["total_found"] = total_count
        scan_state["status"] = "parsing"
        
        movies_batch = []
        batch_size = 50
        
        for idx, (root, f) in enumerate(all_video_files):
            scan_state["current_file"] = f
            scan_state["progress_percent"] = int(((idx + 1) / max(1, total_count)) * 100)
            
            metadata = parse_metadata(base_dir, root, f)
            
            code = metadata["code"]
            poster = None
            if code and code in image_by_code:
                poster = image_by_code[code]
            elif root in image_by_folder:
                base_name = os.path.splitext(f)[0].lower()
                for img in image_by_folder[root]:
                    if os.path.splitext(os.path.basename(img))[0].lower() == base_name:
                        poster = img
                        break
                if not poster and image_by_folder[root]:
                    poster = image_by_folder[root][0]
            else:
                parent_root = os.path.dirname(root)
                if parent_root in image_by_folder and image_by_folder[parent_root]:
                    poster = image_by_folder[parent_root][0]
            metadata["poster_path"] = poster
            
            if root in sub_by_folder:
                base_name = os.path.splitext(f)[0].lower()
                for sub in sub_by_folder[root]:
                    if os.path.splitext(os.path.basename(sub))[0].lower() == base_name:
                        metadata["subtitle_path"] = sub
                        metadata["has_sub_thai"] = True
                        break
                if not metadata["subtitle_path"] and sub_by_folder[root]:
                    metadata["subtitle_path"] = sub_by_folder[root][0]
                    metadata["has_sub_thai"] = True
                    
            movies_batch.append(metadata)
            
            if len(movies_batch) >= batch_size:
                save_movies_batch(movies_batch)
                movies_batch = []
                
        if movies_batch:
            save_movies_batch(movies_batch)
            
        set_setting("last_scan_time", time.strftime("%Y-%m-%d %H:%M:%S"))
        set_setting("total_movies", str(total_count))
        
        scan_state["status"] = "completed"
        return True
        
    except Exception as e:
        scan_state["status"] = "error"
        scan_state["error"] = str(e)
        return False
    finally:
        scan_state["is_scanning"] = False

def start_scan_async():
    thread = threading.Thread(target=run_library_scan, daemon=True)
    thread.start()
    return thread

def clean_orphaned_movies():
    active_path = get_active_media_path()
    if not active_path or not os.path.exists(active_path):
        # Abort cleanup if NAS share is offline/disconnected to avoid wiping the DB
        return 0
    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT id, file_path FROM movies")
        rows = cursor.fetchall()
        missing_ids = [(r['id'],) for r in rows if not r['file_path'] or not os.path.exists(r['file_path'])]
        if missing_ids:
            for i in range(0, len(missing_ids), 200):
                cursor.executemany("DELETE FROM movies WHERE id = ?", missing_ids[i:i + 200])
        return len(missing_ids)
