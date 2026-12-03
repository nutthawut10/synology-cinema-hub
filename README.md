<div align="center">

# 🎬 Synology Cinema Hub

**Self-Hosted NAS Video Streaming & Multi-User Media Server**  
*เว็บสตรีมมิ่งคลังวิดีโอส่วนตัวจาก Synology NAS พร้อมระบบแยกโปรไฟล์ผู้ใช้, บัฟเฟอร์ล่วงหน้า 15 นาที และเครื่องเล่นวิดีโอสไตล์โรงหนัง*

[![Python](https://img.shields.io/badge/Python-3.10+-3776AB?style=flat-square&logo=python&logoColor=white)](https://www.python.org/)
[![Flask](https://img.shields.io/badge/Flask-3.x-000000?style=flat-square&logo=flask&logoColor=white)](https://flask.palletsprojects.com/)
[![Waitress](https://img.shields.io/badge/WSGI-Waitress%2032%20Threads-e50914?style=flat-square)](https://docs.pylonsproject.org/projects/waitress/)
[![Database](https://img.shields.io/badge/Database-MySQL%20%2F%20MariaDB-4479A1?style=flat-square&logo=mariadb&logoColor=white)](https://mariadb.org/)
[![PWA Ready](https://img.shields.io/badge/PWA-Mobile%20Ready-10b981?style=flat-square)](https://web.dev/progressive-web-apps/)

[🇹🇭 อ่านภาษาไทย](#-ภาษาไทย) • [🇬🇧 Read in English](#-english) • [🚀 Quick Start](#-ติดตั้งและเริ่มใช้งาน--quick-start)

<br/>

![Synology Cinema Hub Showcase](docs/images/hero-banner.jpg)

</div>

---

## 🇹🇭 ภาษาไทย

### ทำไมถึงทำโปรเจกต์นี้?
โปรเจกต์นี้ทำขึ้นมาเพื่อใช้เปิดดูคลังวิดีโอขนาดใหญ่ที่เก็บบน **Synology NAS** (หรือโฟลเดอร์บนเครื่อง/SMB) ผ่านเบราว์เซอร์ได้ทั้งบนคอมพิวเตอร์และมือถือ โดยเน้นให้ **เปิดดูไว ลื่น ไม่ต้องแปลงไฟล์หนักๆ ตลอดเวลา** มีหน้าตาเรียบง่ายทันสมัยแบบ Dark Mode และสามารถแบ่งให้คนในบ้านหรือเพื่อนสมัครสมาชิกเข้ามาดูแบบแยกประวัติการดู รายการโปรด และเพลย์ลิสต์ของใครของมันได้ครบ

### ฟีเจอร์หลักที่ทำไว้
- **⚡ ระบบสตรีมมิ่งลื่นไหล + โหลดบัฟเฟอร์ล่วงหน้า 15 นาที**
  - รองรับ **Direct HTTP 206 Range Streaming** (สตรีมตรงไม่เสียคุณภาพ), **HLS Adaptive** (สำหรับมือถือ/iOS พร้อมตั้งเป้า Pre-buffer ล่วงหน้าสูงสุด 15 นาที / 900 วินาที) และ **Live Remux** (แก้ไฟล์ `.mkv` ที่เสียงไม่ออกบนเบราว์เซอร์)
  - แถบ Timeline สไตล์ YouTube แสดงช่วงที่โหลดล่วงหน้าไว้แล้วแบบโปร่งแสง พร้อมภาพตัวอย่างตอนเลื่อนเมาส์ (Hover Preview)
- **🎛️ เครื่องเล่นวิดีโอ & แผง Pro Tools ดีไซน์ใหม่**
  - **Cinema Lights-Off Mode** (`D` หรือ `Esc`): หรี่แสงรอบจอให้เหลือแค่วิดีโอเหมือนดูในโรงหนัง
  - **Quick Seek & Skip Intro**: ปุ่มข้ามเวลา `-30s / -10s / +10s / +30s / +1m / +90s / +5m`
  - **Mobile Gestures**: แตะสองครั้งซ้าย/ขวาเพื่อกรอ ±10 วิ, ปัดขึ้น-ลงฝั่งซ้ายปรับความสว่างหน้าจอ, ปัดขึ้น-ลงฝั่งขวาปรับเสียง พร้อม HUD กลางจอ
  - **เครื่องมือเสริมครบ**: เล่นวน A-B Loop, ปรับความเร็ว 0.5x–2.0x, เร่งเสียงสูงสุด 300%, Picture-in-Picture (PiP), จูนเวลาซับไตเติล (`±0.5s`), แคปภาพหน้าจอ, ตั้งเฟรมปัจจุบันเป็นรูปปก และปักหมุดฉากสำคัญ (Scene Markers)
- **👥 ระบบสมาชิก, แบ่ง Role และแยกโปรไฟล์ 100%**
  - สมัครสมาชิก (`/login?mode=register`) และเข้าสู่ระบบแยกสิทธิ์ **Admin** และ **User**
  - แยกข้อมูลส่วนตัวต่อบัญชีอย่างอิสระ: ประวัติการรับชม (ดูต่อจากจุดเดิม), รายการโปรด, บันทึกไว้ดูทีหลัง, เพลย์ลิสต์ส่วนตัว และหมุดฉาก
  - ปุ่ม **🎲 สุ่มเรื่อง (Random Pick)** ช่วยเลือกเรื่องดูเมื่อคิดไม่ออก
- **🛡️ ระบบจัดการแอดมิน & ความปลอดภัยพื้นฐาน**
  - แดชบอร์ดจัดการคลังวิดีโอ, สแกนไฟล์อัตโนมัติ (Auto-Scanner), ตรวจไฟล์ซ้ำ/ไฟล์เสีย (Health Audit), ดึงข้อมูลเรื่องย่อ และตั้งค่า NAS/Privacy PIN
  - จัดการบัญชีผู้ใช้ เปลี่ยน Role (`admin` / `user`), ระงับบัญชี และดู **Security Audit Log** (บันทึกการล็อกอิน/เปลี่ยนสิทธิ์พร้อม IP)
  - ป้องกัน Brute-force ด้วย Rate Limiter, เข้ารหัสรหัสผ่านด้วย `werkzeug.security`, ใช้ `hmac.compare_digest` และ Security HTTP Headers
- **🚀 ปรับจูนรองรับคนเข้าใช้งานพร้อมกันจำนวนมาก**
  - รันบน **Waitress Production WSGI** (`32 threads`, `connection_limit=256`, `backlog=256`)
  - เชื่อมต่อ **MySQL / MariaDB** ผ่าน Connection Pool (`32 connections`) พร้อม TTL Cache แยกตามผู้ใช้ และบีบอัด Gzip + PWA Service Worker

<br/>

<div align="center">

### 🎥 ตัวอย่างหน้าเครื่องเล่นวิดีโอ & แผง Pro Tools / Player UI Showcase

![Player UI Showcase](docs/images/player-showcase.jpg)

</div>

### 🏗️ สถาปัตยกรรมระบบ / System Architecture

```mermaid
flowchart LR
    Client["Browser / Mobile PWA"] -->|HTTPS / HTTP 206 / HLS| WSGI["Waitress Production WSGI (32 Threads)"]
    WSGI --> Flask["Flask App (Auth, RBAC, Per-User Profiles)"]
    Flask --> Pool["MariaDB / MySQL Pool (32 Connections)"]
    Flask --> Streamer["Streamer Engine (Direct / HLS / Live Remux)"]
    Streamer --> NAS["Synology NAS (SMB / UNC Media Library)"]
    Flask --> Scanner["Auto-Scanner & FFmpeg Thumbnails"]
    Scanner --> NAS
```

---

## 🇬🇧 English

### Why I Built This
I wanted a fast, lightweight, self-hosted web app to stream a large video collection stored on a **Synology NAS** (via mapped SMB drive or UNC path) across both desktop and mobile browsers — without the heavy bloat of full media suites. It started as a personal viewer and evolved into a multi-user streaming hub with isolated profiles, a 15-minute lookahead HLS buffer, Cinema Lights-Off mode, and a high-concurrency WSGI backend.

### Key Highlights
- **⚡ Multi-Mode Streaming & 15-Minute Pre-Buffering**
  - Supports **Direct HTTP 206** byte-range streaming, **HLS** (iOS/mobile-friendly with a 900s / 15-minute buffer target), and on-the-fly **Live Remux** via FFmpeg for MKV audio compatibility.
  - Custom YouTube-style scrubber with translucent buffered-range visualization and hover frame previews.
- **🎛️ Modern Video Player & Modular Pro Tools**
  - **Cinema Lights-Off Mode** (`D` / `Esc`) dims everything except the video stage.
  - **Modular Pro Tools Deck**: Quick-seek pills including **Skip Intro (`+90s`)**, segmented **A-B Loop**, playback speed (`0.5x–2.0x`), **Audio Boost (up to 300%)**, **Picture-in-Picture (PiP)**, subtitle offset tuning (`±0.5s`), frame capture, set-frame-as-poster, and **Scene Markers**.
  - **Mobile Touch Controls**: Double-tap left/right to seek ±10s, vertical swipe left for brightness, vertical swipe right for volume with a floating HUD.
- **👥 Multi-User Auth, RBAC & Profile Isolation**
  - Built-in **Register / Login** with `admin` and `user` roles.
  - Complete per-user isolation for **Watch History / Continue Watching**, **Favorites**, **Watch Later**, **Playlists**, and **Scene Markers**.
  - **🎲 Random Pick** button (`/api/movies/random`) respecting active filters.
- **🛡️ Admin Console & Security Baseline**
  - Manage NAS paths, run scheduled auto-scans, audit duplicate/broken files, manage user roles & active status, and review the **Security Audit Log**.
  - Rate-limited auth endpoints, hashed passwords (`werkzeug.security`), `hmac.compare_digest`, Privacy PIN lock, and standard HTTP security headers.
- **🚀 Tuned for High Concurrency**
  - Powered by **Waitress Production WSGI** (`threads=32`, `connection_limit=256`, `backlog=256`) backed by a **32-connection MySQL/MariaDB pool**, per-user TTL caches, Gzip compression, and a version-aware PWA Service Worker.

---

## 📁 โครงสร้างโปรเจกต์ / Project Structure

```text
.
├── app.py                # Main Flask app, Auth/RBAC, APIs & Waitress WSGI runner
├── database.py           # MariaDB/MySQL connection pool & schema migrations
├── streamer.py           # HTTP 206 Direct Stream, HLS transcoding & Live Remux (FFmpeg)
├── scanner.py            # Media library scanner & thumbnail extraction
├── auto_scanner.py       # Background scheduled library scanner
├── nas_connector.py      # Synology NAS DSM integration & storage metrics
├── metadata_fetcher.py   # Metadata & synopsis fetcher
├── config.example.py     # Configuration template (copy to config.py)
├── requirements.txt      # Python dependencies
├── templates/            # Jinja2 HTML templates (index, player, admin, login, pin)
└── static/               # CSS, JS, PWA manifest & Service Worker
```

---

## 🚀 ติดตั้งและเริ่มใช้งาน / Quick Start

### 1. ความต้องการระบบ / Prerequisites
- **Python 3.10+**
- **MySQL 8+ หรือ MariaDB 10.5+**
- **FFmpeg** (อยู่ใน `PATH` สำหรับสร้างภาพปก, HLS และ Live Remux)

### 2. โคลนโปรเจกต์และติดตั้งแพ็กเกจ / Clone & Install
```bash
git clone https://github.com/nutthawut10/synology-cinema-hub.git
cd synology-cinema-hub
pip install -r requirements.txt
```

### 3. ตั้งค่าไฟล์ Config / Configure
คัดลอกไฟล์ตัวอย่างแล้วแก้ไขค่าการเชื่อมต่อฐานข้อมูล, พาธไฟล์วิดีโอ และรหัสผ่าน Admin:  
*(Copy the example config and fill in your DB credentials, media path, and admin account:)*

```bash
cp config.example.py config.py
```
> ⚠️ **หมายเหตุความปลอดภัย / Security Note:** ไฟล์ `config.py` ถูกใส่ไว้ใน `.gitignore` แล้ว ห้าม commit รหัสผ่านจริงหรือ `SECRET_KEY` ขึ้น Public Repository เด็ดขาด

### 4. สร้างตารางฐานข้อมูลและรันเซิร์ฟเวอร์ / Initialize DB & Run
```bash
python database.py
python app.py
```
เมื่อรันสำเร็จ เปิดเบราว์เซอร์ไปที่:
- **หน้าหลัก (Web App):** `http://localhost:8088/`
- **หน้าแอดมิน (Admin Panel):** `http://localhost:8088/admin`
- **เข้าสู่ระบบ / สมัครสมาชิก (Auth):** `http://localhost:8088/login`

---

## ⌨️ คีย์ลัด & การควบคุม / Shortcuts & Gestures

| Shortcut / Gesture | ภาษาไทย | English |
| :--- | :--- | :--- |
| `Space` / `K` | เล่น / หยุดชั่วคราว | Play / Pause |
| `J` / `L` หรือ `←` / `→` | ย้อนกลับ / ข้ามไปข้างหน้า 10 วินาที | Seek -10s / +10s |
| `D` / `Esc` | เปิด-ปิดโหมดมืดโรงหนัง | Toggle Cinema Lights-Off Mode |
| `F` | เต็มหน้าจอ | Toggle Fullscreen |
| `M` | ปิด/เปิดเสียง | Mute / Unmute |
| `C` | เปิด/ปิดซับไตเติล | Toggle Subtitles |
| **Double-tap ซ้าย/ขวา (มือถือ)** | กรอถอยหลัง / ไปข้างหน้า 10 วิ | Seek ±10s (Mobile) |
| **ปัดขึ้น-ลง ฝั่งซ้าย / ขวา (มือถือ)** | ปรับความสว่าง / ปรับระดับเสียง | Adjust Brightness / Volume (Mobile) |

---

## 📝 License
This project is released for personal & educational self-hosting use. Feel free to fork, customize, and improve it for your own NAS setup!
