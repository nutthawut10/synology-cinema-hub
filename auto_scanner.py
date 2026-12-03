import time
import threading
from datetime import datetime, timedelta
from database import get_setting, set_setting
import scanner

class AutoScannerManager:
    def __init__(self):
        self._thread = None
        self._stop_event = threading.Event()
        self._lock = threading.Lock()
        self._next_run_epoch = 0

    def get_config(self):
        """Retrieve current auto-scan configuration from database"""
        enabled = get_setting('auto_scan_enabled', '1') == '1'
        try:
            interval_min = int(get_setting('auto_scan_interval_minutes', '60'))
        except (ValueError, TypeError):
            interval_min = 60
        last_run = get_setting('auto_scan_last_run', '')
        last_summary = get_setting('auto_scan_last_summary', 'ยังไม่มีการสแกนอัตโนมัติ')
        return {
            "enabled": enabled,
            "interval_minutes": interval_min,
            "last_run": last_run,
            "last_summary": last_summary
        }

    def update_config(self, enabled: bool, interval_minutes: int):
        """Update configuration and recalculate next run timestamp"""
        with self._lock:
            interval_minutes = max(5, int(interval_minutes))
            set_setting('auto_scan_enabled', '1' if enabled else '0')
            set_setting('auto_scan_interval_minutes', str(interval_minutes))

            now_epoch = time.time()
            if enabled:
                self._next_run_epoch = now_epoch + (interval_minutes * 60)
            else:
                self._next_run_epoch = 0

        return self.get_status()

    def get_status(self):
        """Get live status of the auto-scanner for Admin panel"""
        cfg = self.get_config()
        now_epoch = time.time()

        is_scanning = scanner.scan_state.get('is_scanning', False)
        scan_progress = scanner.scan_state.get('progress_percent', 0)
        total_found = scanner.scan_state.get('total_found', 0)

        next_run_str = ''
        seconds_left = 0
        if cfg['enabled'] and self._next_run_epoch > 0:
            seconds_left = max(0, int(self._next_run_epoch - now_epoch))
            next_dt = datetime.fromtimestamp(self._next_run_epoch)
            next_run_str = next_dt.strftime('%Y-%m-%d %H:%M:%S')

        return {
            "enabled": cfg['enabled'],
            "interval_minutes": cfg['interval_minutes'],
            "last_run": cfg['last_run'] or '-',
            "last_summary": cfg['last_summary'],
            "next_run": next_run_str or '-',
            "seconds_left": seconds_left,
            "is_scanning": is_scanning,
            "scan_progress": scan_progress,
            "total_found": total_found
        }

    def trigger_immediate_scan(self):
        """Manually trigger a scan immediately via auto-scanner queue"""
        if scanner.scan_state.get('is_scanning', False):
            return False, "ระบบกำลังสแกนอยู่แล้ว"

        def _run():
            self._execute_scan("Manual Trigger")

        t = threading.Thread(target=_run, daemon=True)
        t.start()
        return True, "เริ่มการสแกนทันทีแล้ว"

    def _execute_scan(self, trigger_source="Auto-Schedule"):
        now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
        print(f"[{trigger_source}] Starting Synology NAS library scan at {now_str}...")

        try:
            success = scanner.run_library_scan()
            found = scanner.scan_state.get('total_found', 0)
            finish_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
            summary = f"สแกนสำเร็จเมื่อ {finish_str} (พบทั้งหมด {found:,} เรื่อง)" if success else f"สแกนผิดพลาดเมื่อ {finish_str}"
        except Exception as e:
            finish_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
            summary = f"เกิดข้อผิดพลาด: {str(e)} ({finish_str})"

        set_setting('auto_scan_last_run', finish_str)
        set_setting('auto_scan_last_summary', summary)

        # Reset next run timer
        cfg = self.get_config()
        if cfg['enabled']:
            with self._lock:
                self._next_run_epoch = time.time() + (cfg['interval_minutes'] * 60)

    def _loop(self):
        """Continuous background watcher loop"""
        cfg = self.get_config()
        now_epoch = time.time()
        if cfg['enabled']:
            # Schedule first auto-scan for `interval_minutes` from startup
            self._next_run_epoch = now_epoch + (cfg['interval_minutes'] * 60)
        else:
            self._next_run_epoch = 0

        print(f"[AutoScanner] Background scheduler initialized. Auto-scan={cfg['enabled']}, interval={cfg['interval_minutes']}m.")

        while not self._stop_event.is_set():
            time.sleep(5)  # Responsive 5-second polling interval

            try:
                cfg = self.get_config()
                if not cfg['enabled']:
                    continue

                now = time.time()
                if self._next_run_epoch > 0 and now >= self._next_run_epoch:
                    if not scanner.scan_state.get('is_scanning', False):
                        self._execute_scan("Auto-Scheduler 1H")
                    else:
                        # Defer by 2 minutes if another scan is in flight
                        with self._lock:
                            self._next_run_epoch = now + 120
            except Exception as e:
                print(f"[AutoScanner] Error in scheduler loop: {e}")

    def start_daemon(self):
        """Start the background timer thread once"""
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._loop, name="NAS-AutoScanner-Daemon", daemon=True)
        self._thread.start()

auto_scanner = AutoScannerManager()
