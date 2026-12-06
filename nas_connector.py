import os
import time
import shutil
import threading
import urllib.request
import urllib.parse
import json
import ssl
from database import get_setting, set_setting
from config import NAS_MEDIA_PATH, NAS_MEDIA_PATH_UNC

_VALID_MODES = {"auto", "local", "synology_api"}
_VALID_PROTOCOLS = {"http", "https"}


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
            "nas_share_path": get_setting("nas_share_path", "/Share File/Bittorrent/Movie/Japan"),
            "nas_local_path": get_setting("nas_local_path", NAS_MEDIA_PATH),
            "nas_unc_path": get_setting("nas_unc_path", NAS_MEDIA_PATH_UNC),
            "auto_scan_startup": get_setting("auto_scan_startup", "1") == "1",
        }

    def save_config(self, data):
        if not isinstance(data, dict):
            return
        keys = [
            "nas_mode", "nas_host", "nas_port", "nas_protocol",
            "nas_username", "nas_password", "nas_share_path",
            "nas_local_path", "nas_unc_path", "auto_scan_startup"
        ]
        for k in keys:
            if k not in data:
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
        return f"{cfg['nas_protocol']}://{cfg['nas_host']}:{cfg['nas_port']}"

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

    def login_webapi(self, custom_cfg=None):
        """
        Authenticate against Synology DSM WebAPI (SYNO.API.Auth)
        """
        cfg = custom_cfg or self.get_config()
        if not cfg.get("nas_username") or not cfg.get("nas_password"):
            return {"success": False, "error": "กรุณาระบุ Username และ Password ของ Synology DSM"}

        try:
            # Try version 6 / 3 / 2 for broad DSM 6 & DSM 7 compatibility
            for ver in ["6", "3", "2"]:
                try:
                    res = self._api_request("auth.cgi", {
                        "api": "SYNO.API.Auth",
                        "version": ver,
                        "method": "login",
                        "account": cfg["nas_username"],
                        "passwd": cfg["nas_password"],
                        "session": "FileStation",
                        "format": "sid"
                    }, cfg)
                    if res.get("success") and "data" in res and "sid" in res["data"]:
                        sid = res["data"]["sid"]
                        with self._lock:
                            self._sid = sid
                            self._last_login = time.time()
                        return {"success": True, "sid": sid, "version": ver}
                except Exception:
                    continue

            return {"success": False, "error": "การยืนยันตัวตนล้มเหลว กรุณาตรวจสอบ Username/Password หรือสิทธิ์การใช้ File Station"}
        except Exception as e:
            return {"success": False, "error": f"ไม่สามารถเชื่อมต่อ WebAPI ได้: {str(e)}"}

    def list_webapi_shares(self, custom_cfg=None):
        """
        List shared folders on Synology NAS via FileStation API
        """
        cfg = custom_cfg or self.get_config()
        auth = self.login_webapi(cfg)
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
