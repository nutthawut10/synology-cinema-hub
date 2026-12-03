import os

# Base directory for your media library on NAS / local storage
# Primary local path (mapped SMB drive or local folder)
NAS_MEDIA_PATH = os.environ.get("NAS_MEDIA_PATH", r"Z:\Media\Videos")

# Fallback UNC path if the mapped drive is disconnected
NAS_MEDIA_PATH_UNC = os.environ.get("NAS_MEDIA_PATH_UNC", r"\\192.168.1.100\Media\Videos")

# Synology NAS DSM URL (optional)
SYNOLOGY_NAS_URL = os.environ.get("SYNOLOGY_NAS_URL", "http://192.168.1.100:5000")

# Application Server Settings
SERVER_HOST = os.environ.get("SERVER_HOST", "0.0.0.0")
SERVER_PORT = int(os.environ.get("SERVER_PORT", 8088))
SERVER_ALT_PORT = int(os.environ.get("SERVER_ALT_PORT", 80))

# Default Admin Account (change these before deploying!)
ADMIN_USERNAME = os.environ.get("ADMIN_USERNAME", "admin")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "change_me_strong_password")
SECRET_KEY = os.environ.get("SECRET_KEY", "replace_this_with_a_long_random_secret_key")

# Project Paths
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, "japan_hub.db")
CACHE_DIR = os.path.join(BASE_DIR, "cache")
THUMBNAILS_DIR = os.path.join(CACHE_DIR, "thumbnails")

# MySQL / MariaDB Database Configuration
MYSQL_HOST = os.environ.get("MYSQL_HOST", "127.0.0.1")
MYSQL_PORT = int(os.environ.get("MYSQL_PORT", 3306))
MYSQL_USER = os.environ.get("MYSQL_USER", "root")
MYSQL_PASSWORD = os.environ.get("MYSQL_PASSWORD", "your_mysql_password")
MYSQL_DATABASE = os.environ.get("MYSQL_DATABASE", "japan_hub")

# Ensure required directories exist
os.makedirs(CACHE_DIR, exist_ok=True)
os.makedirs(THUMBNAILS_DIR, exist_ok=True)

# Supported media extensions
VIDEO_EXTENSIONS = {'.mp4', '.mkv', '.avi', '.wmv', '.ts', '.mov', '.flv'}
IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp'}
SUBTITLE_EXTENSIONS = {'.srt', '.vtt', '.ass', '.ssa'}
