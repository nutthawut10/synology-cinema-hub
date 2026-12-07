import queue
from datetime import datetime
import pymysql
import pymysql.cursors
from werkzeug.security import generate_password_hash
from config import (
    MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE,
    ADMIN_USERNAME, ADMIN_PASSWORD
)

_POOL_MAX_SIZE = 32
_conn_pool = queue.LifoQueue(maxsize=_POOL_MAX_SIZE)


def _translate_qmarks(sql: str, has_params: bool = False) -> str:
    """Translate SQLite '?' placeholders to '%s' and escape literal '%' inside quotes when params are provided."""
    if "?" not in sql and not (has_params and "%" in sql):
        return sql
    out = []
    in_single = False
    in_double = False
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if ch == "\\" and (in_single or in_double) and i + 1 < n:
            out.append(ch)
            out.append(sql[i + 1])
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            out.append(ch)
        elif ch == '"' and not in_single:
            in_double = not in_double
            out.append(ch)
        elif ch == "?" and not in_single and not in_double:
            out.append("%s")
        elif ch == "%" and (in_single or in_double) and has_params:
            if i + 1 < n and sql[i + 1] == "%":
                out.append("%%")
                i += 2
                continue
            out.append("%%")
        else:
            out.append(ch)
        i += 1
    return "".join(out)


class HybridRow(dict):
    """Dict subclass that also supports integer positional indexing like sqlite3.Row."""

    def __getitem__(self, key):
        if isinstance(key, int):
            return list(self.values())[key]
        return super().__getitem__(key)


def _wrap_row(row):
    return HybridRow(row) if isinstance(row, dict) else row


class MySQLCursorWrapper:
    """Wraps pymysql DictCursor to accept SQLite '?' placeholders cleanly."""

    def __init__(self, cursor):
        self._cursor = cursor

    def execute(self, sql, params=None):
        has_params = params is not None and (not isinstance(params, (tuple, list, dict)) or len(params) > 0)
        translated = _translate_qmarks(sql, has_params=has_params)
        if not has_params:
            return self._cursor.execute(translated)
        return self._cursor.execute(translated, tuple(params) if not isinstance(params, (tuple, list, dict)) else params)

    def executemany(self, sql, seq_of_params):
        translated = _translate_qmarks(sql, has_params=bool(seq_of_params))
        return self._cursor.executemany(translated, seq_of_params)

    def fetchone(self):
        return _wrap_row(self._cursor.fetchone())

    def fetchall(self):
        return [_wrap_row(r) for r in self._cursor.fetchall()]

    def fetchmany(self, size=None):
        return [_wrap_row(r) for r in self._cursor.fetchmany(size)]

    @property
    def lastrowid(self):
        return self._cursor.lastrowid

    @property
    def rowcount(self):
        return self._cursor.rowcount

    def close(self):
        return self._cursor.close()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.close()

    def __iter__(self):
        return (_wrap_row(r) for r in self._cursor)

    def __getattr__(self, name):
        return getattr(self._cursor, name)


class MySQLConnectionWrapper:
    """Wraps pymysql Connection to provide sqlite3-compatible .execute() and pooled .close()."""

    def __init__(self, conn, pooled=True):
        self._conn = conn
        self._pooled = pooled
        self._closed = False

    def cursor(self):
        return MySQLCursorWrapper(self._conn.cursor(pymysql.cursors.DictCursor))

    def execute(self, sql, params=None):
        cur = self.cursor()
        cur.execute(sql, params)
        return cur

    def commit(self):
        return self._conn.commit()

    def rollback(self):
        return self._conn.rollback()

    def close(self):
        if self._closed:
            return
        self._closed = True
        if self._pooled and getattr(self._conn, "open", False):
            try:
                self._conn.rollback()
                _conn_pool.put_nowait(self._conn)
                return
            except Exception:
                pass
        try:
            self._conn.close()
        except Exception:
            pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        if exc_type:
            try:
                self._conn.rollback()
            except Exception:
                pass
        else:
            try:
                self._conn.commit()
            except Exception:
                pass
        self.close()

    def __getattr__(self, name):
        return getattr(self._conn, name)


def _connect_raw(database=MYSQL_DATABASE):
    return pymysql.connect(
        host=MYSQL_HOST,
        port=MYSQL_PORT,
        user=MYSQL_USER,
        password=MYSQL_PASSWORD,
        database=database,
        charset="utf8mb4",
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=False,
        connect_timeout=10,
        read_timeout=30,
        write_timeout=30,
    )


def get_db():
    while True:
        try:
            raw_conn = _conn_pool.get_nowait()
        except queue.Empty:
            raw_conn = None
            break
        try:
            if getattr(raw_conn, "open", False):
                raw_conn.ping(reconnect=True)
                return MySQLConnectionWrapper(raw_conn, pooled=True)
        except Exception:
            try:
                raw_conn.close()
            except Exception:
                pass
    return MySQLConnectionWrapper(_connect_raw(MYSQL_DATABASE), pooled=True)


def _ensure_index(cursor, table_name, index_name, index_cols_sql):
    cursor.execute(
        """
        SELECT 1 FROM information_schema.STATISTICS
        WHERE table_schema = %s AND table_name = %s AND index_name = %s
        LIMIT 1
        """,
        (MYSQL_DATABASE, table_name, index_name),
    )
    if not cursor.fetchone():
        cursor.execute(f"CREATE INDEX {index_name} ON {table_name} ({index_cols_sql})")


def init_db():
    # Ensure database exists on que-home.com MySQL/MariaDB server
    bootstrap = _connect_raw(database=None)
    try:
        with bootstrap.cursor() as cur:
            cur.execute(
                f"CREATE DATABASE IF NOT EXISTS `{MYSQL_DATABASE}` "
                "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
            )
        bootstrap.commit()
    finally:
        bootstrap.close()

    with get_db() as conn:
        _init_schema(conn)


def _init_schema(conn):
    cursor = conn.cursor()
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS movies (
        id VARCHAR(64) PRIMARY KEY,
        code VARCHAR(128),
        title TEXT,
        actress VARCHAR(255),
        collection VARCHAR(255),
        folder_name VARCHAR(255),
        file_path VARCHAR(512) UNIQUE,
        rel_path VARCHAR(512),
        file_name VARCHAR(255),
        file_size BIGINT,
        size_fmt VARCHAR(64),
        extension VARCHAR(32),
        quality VARCHAR(64),
        has_sub_thai TINYINT DEFAULT 0,
        is_uncensored TINYINT DEFAULT 0,
        poster_path VARCHAR(512),
        subtitle_path VARCHAR(512),
        views INT DEFAULT 0,
        rating INT DEFAULT 0,
        tags TEXT,
        notes TEXT,
        duration_sec DOUBLE DEFAULT 0,
        is_hidden TINYINT DEFAULT 0,
        file_mtime DOUBLE DEFAULT 0,
        file_date VARCHAR(64) DEFAULT '',
        description TEXT,
        studio VARCHAR(255) DEFAULT '',
        release_date VARCHAR(64) DEFAULT '',
        director VARCHAR(255) DEFAULT '',
        series VARCHAR(255) DEFAULT '',
        meta_fetched TINYINT DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)

    # Safe column migration for existing DB
    cursor.execute(
        """
        SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE table_schema = %s AND table_name = 'movies'
        """,
        (MYSQL_DATABASE,),
    )
    existing_cols = {row['COLUMN_NAME'] for row in cursor.fetchall()}
    migrations = [
        ("views", "INT DEFAULT 0"),
        ("rating", "INT DEFAULT 0"),
        ("tags", "TEXT"),
        ("notes", "TEXT"),
        ("duration_sec", "DOUBLE DEFAULT 0"),
        ("is_hidden", "TINYINT DEFAULT 0"),
        ("file_mtime", "DOUBLE DEFAULT 0"),
        ("file_date", "VARCHAR(64) DEFAULT ''"),
        ("description", "TEXT"),
        ("studio", "VARCHAR(255) DEFAULT ''"),
        ("release_date", "VARCHAR(64) DEFAULT ''"),
        ("director", "VARCHAR(255) DEFAULT ''"),
        ("series", "VARCHAR(255) DEFAULT ''"),
        ("meta_fetched", "TINYINT DEFAULT 0"),
    ]
    for col_name, col_def in migrations:
        if col_name not in existing_cols:
            try:
                cursor.execute(f"ALTER TABLE movies ADD COLUMN {col_name} {col_def}")
            except Exception:
                pass

    # Indexes for fast search and filtering
    _ensure_index(cursor, "movies", "idx_code", "code")
    _ensure_index(cursor, "movies", "idx_actress", "actress")
    _ensure_index(cursor, "movies", "idx_collection", "collection")
    _ensure_index(cursor, "movies", "idx_sub_thai", "has_sub_thai")
    _ensure_index(cursor, "movies", "idx_uncensored", "is_uncensored")
    _ensure_index(cursor, "movies", "idx_quality", "quality")
    _ensure_index(cursor, "movies", "idx_file_mtime", "file_mtime")
    _ensure_index(cursor, "movies", "idx_movies_hidden_mtime", "is_hidden, file_mtime DESC")
    _ensure_index(cursor, "movies", "idx_movies_actress_mtime", "actress, file_mtime DESC")
    _ensure_index(cursor, "movies", "idx_movies_collection_mtime", "collection, file_mtime DESC")
    _ensure_index(cursor, "movies", "idx_movies_quality_mtime", "quality, file_mtime DESC")
    _ensure_index(cursor, "movies", "idx_movies_code_size", "code, file_size DESC")
    _ensure_index(cursor, "movies", "idx_movies_hidden_views", "is_hidden, views DESC")
    _ensure_index(cursor, "movies", "idx_movies_hidden_sub_mtime", "is_hidden, has_sub_thai, file_mtime DESC")

    # Users table (Register / Login / Role / Profile)
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(64) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        display_name VARCHAR(128) DEFAULT '',
        role VARCHAR(32) NOT NULL DEFAULT 'user',
        avatar_color VARCHAR(32) DEFAULT '#e11d48',
        is_active TINYINT DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_login DATETIME NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)

    # Bootstrap default admin account (id=1) if missing
    cursor.execute("SELECT id FROM users WHERE username = %s", (ADMIN_USERNAME,))
    if not cursor.fetchone():
        cursor.execute(
            """
            INSERT INTO users (username, password_hash, display_name, role, avatar_color, is_active)
            VALUES (%s, %s, %s, 'admin', '#e11d48', 1)
            """,
            (ADMIN_USERNAME, generate_password_hash(ADMIN_PASSWORD), ADMIN_USERNAME),
        )

    # Security Audit Logs table
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS security_audit_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        event_type VARCHAR(64) NOT NULL,
        username VARCHAR(64) DEFAULT '',
        ip_address VARCHAR(64) DEFAULT '',
        detail TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)
    _ensure_index(cursor, "security_audit_logs", "idx_audit_created", "created_at DESC")

    def _has_col(tbl, col):
        cursor.execute(
            """
            SELECT 1 FROM information_schema.COLUMNS
            WHERE table_schema = %s AND table_name = %s AND COLUMN_NAME = %s
            LIMIT 1
            """,
            (MYSQL_DATABASE, tbl, col),
        )
        return bool(cursor.fetchone())

    # Watch History table (per-user profile)
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS watch_history (
        user_id INT NOT NULL DEFAULT 1,
        movie_id VARCHAR(64) NOT NULL,
        `current_time` DOUBLE DEFAULT 0,
        duration DOUBLE DEFAULT 0,
        percent DOUBLE DEFAULT 0,
        last_watched DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, movie_id),
        FOREIGN KEY (movie_id) REFERENCES movies(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)
    if not _has_col("watch_history", "user_id"):
        try:
            cursor.execute("ALTER TABLE watch_history ADD COLUMN user_id INT NOT NULL DEFAULT 1 FIRST")
            cursor.execute("ALTER TABLE watch_history DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, movie_id)")
        except Exception:
            pass
    _ensure_index(cursor, "watch_history", "idx_watch_history_last_watched", "user_id, last_watched DESC")

    # Favorites table (per-user profile)
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS favorites (
        user_id INT NOT NULL DEFAULT 1,
        movie_id VARCHAR(64) NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, movie_id),
        FOREIGN KEY (movie_id) REFERENCES movies(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)
    if not _has_col("favorites", "user_id"):
        try:
            cursor.execute("ALTER TABLE favorites ADD COLUMN user_id INT NOT NULL DEFAULT 1 FIRST")
            cursor.execute("ALTER TABLE favorites DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, movie_id)")
        except Exception:
            pass

    # Saved Clips table (per-user profile)
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS saved_clips (
        user_id INT NOT NULL DEFAULT 1,
        movie_id VARCHAR(64) NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, movie_id),
        FOREIGN KEY (movie_id) REFERENCES movies(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)
    if not _has_col("saved_clips", "user_id"):
        try:
            cursor.execute("ALTER TABLE saved_clips ADD COLUMN user_id INT NOT NULL DEFAULT 1 FIRST")
            cursor.execute("ALTER TABLE saved_clips DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, movie_id)")
        except Exception:
            pass
    _ensure_index(cursor, "saved_clips", "idx_saved_clips_created", "user_id, created_at DESC")

    # Scene Markers table (per-user profile)
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS scene_markers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL DEFAULT 1,
        movie_id VARCHAR(64) NOT NULL,
        time_sec DOUBLE NOT NULL,
        label TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (movie_id) REFERENCES movies(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)
    if not _has_col("scene_markers", "user_id"):
        try:
            cursor.execute("ALTER TABLE scene_markers ADD COLUMN user_id INT NOT NULL DEFAULT 1 AFTER id")
        except Exception:
            pass
    _ensure_index(cursor, "scene_markers", "idx_markers_movie", "user_id, movie_id")

    # Actress Profiles table
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS actress_profiles (
        name VARCHAR(255) PRIMARY KEY,
        jp_name VARCHAR(255) DEFAULT '',
        cover_movie_id VARCHAR(64) DEFAULT '',
        bio TEXT,
        is_featured TINYINT DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)

    # Playlists table (per-user profile)
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS playlists (
        id VARCHAR(64) PRIMARY KEY,
        user_id INT NOT NULL DEFAULT 1,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        cover_movie_id VARCHAR(64) DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)
    if not _has_col("playlists", "user_id"):
        try:
            cursor.execute("ALTER TABLE playlists ADD COLUMN user_id INT NOT NULL DEFAULT 1 AFTER id")
        except Exception:
            pass
    _ensure_index(cursor, "playlists", "idx_playlists_user", "user_id")

    # Playlist Items
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS playlist_movies (
        playlist_id VARCHAR(64) NOT NULL,
        movie_id VARCHAR(64) NOT NULL,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (playlist_id, movie_id),
        FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
        FOREIGN KEY (movie_id) REFERENCES movies(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)
    _ensure_index(cursor, "playlist_movies", "idx_playlist_movies_pid", "playlist_id")
    _ensure_index(cursor, "playlist_movies", "idx_playlist_movies_mid", "movie_id")

    # Metadata / Key-Value Settings table
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS settings (
        `key` VARCHAR(128) PRIMARY KEY,
        value TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)

    # Versioned Schema Auto-Migrations
    run_auto_migrations(cursor)


def _mig_001_baseline_indexes(cursor):
    _ensure_index(cursor, "watch_history", "idx_watch_history_user_last", "user_id, last_watched")
    _ensure_index(cursor, "favorites", "idx_favorites_user_created", "user_id, created_at")
    _ensure_index(cursor, "saved_clips", "idx_saved_clips_user_created", "user_id, created_at")
    _ensure_index(cursor, "scene_markers", "idx_scene_markers_user_movie", "user_id, movie_id")
    _ensure_index(cursor, "security_audit_logs", "idx_audit_event_created", "event_type, created_at")


def _mig_002_remote_nas_defaults(cursor):
    defaults = [
        ("nas_mode", "auto"),
        ("nas_protocol", "https"),
        ("nas_port", "443"),
        ("nas_share_path", "/Share File/Bittorrent/Movie/Japan"),
    ]
    for k, v in defaults:
        cursor.execute(
            "INSERT IGNORE INTO settings (`key`, value, updated_at) VALUES (%s, %s, CURRENT_TIMESTAMP)",
            (k, v),
        )


def _mig_003_movies_perf_indexes(cursor):
    _ensure_index(cursor, "movies", "idx_movies_hidden_mtime", "is_hidden, file_mtime")
    _ensure_index(cursor, "movies", "idx_movies_actress", "actress")
    _ensure_index(cursor, "movies", "idx_movies_code", "code")


_AUTO_MIGRATIONS = [
    (1, "baseline_multi_user_indexes", _mig_001_baseline_indexes),
    (2, "remote_nas_default_settings", _mig_002_remote_nas_defaults),
    (3, "movies_performance_indexes", _mig_003_movies_perf_indexes),
]


def run_auto_migrations(cursor):
    """Idempotent versioned schema auto-migration runner executed automatically on startup."""
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS schema_migrations (
        version INT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """)
    cursor.execute("SELECT version FROM schema_migrations")
    applied = {int(r["version"]) for r in cursor.fetchall()}

    for version, name, fn in _AUTO_MIGRATIONS:
        if version in applied:
            continue
        fn(cursor)
        cursor.execute(
            "INSERT INTO schema_migrations (version, name) VALUES (%s, %s)",
            (version, name),
        )
        print(f"[AutoMigration] Applied v{version:03d}: {name}")


def save_movies_batch(movies_list):
    if not movies_list:
        return

    update_params = []
    insert_params = []
    now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    for m in movies_list:
        file_date_str = m.get('file_date') or now_str
        file_mtime_val = float(m.get('file_mtime') or 0)
        update_params.append((m['file_path'], m['id'], m['file_path']))
        insert_params.append((
            m['id'], m['code'], m['title'], m['actress'], m['collection'], m['folder_name'],
            m['file_path'], m['rel_path'], m['file_name'], m['file_size'], m['size_fmt'],
            m['extension'], m['quality'], 1 if m['has_sub_thai'] else 0, 1 if m['is_uncensored'] else 0,
            m.get('poster_path'), m.get('subtitle_path'), file_mtime_val, file_date_str, file_date_str,
        ))

    insert_sql = """
        INSERT INTO movies (
            id, code, title, actress, collection, folder_name,
            file_path, rel_path, file_name, file_size, size_fmt,
            extension, quality, has_sub_thai, is_uncensored,
            poster_path, subtitle_path, file_mtime, file_date, updated_at
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        ON DUPLICATE KEY UPDATE
            code = CASE WHEN movies.code IS NOT NULL AND movies.code != '' THEN movies.code ELSE VALUES(code) END,
            actress = CASE WHEN movies.actress IS NOT NULL AND movies.actress != '' AND movies.actress != 'Unknown Actress' THEN movies.actress ELSE VALUES(actress) END,
            collection = CASE WHEN movies.collection IS NOT NULL AND movies.collection != '' THEN movies.collection ELSE VALUES(collection) END,
            folder_name = VALUES(folder_name),
            file_size = VALUES(file_size),
            size_fmt = VALUES(size_fmt),
            quality = VALUES(quality),
            has_sub_thai = GREATEST(COALESCE(movies.has_sub_thai, 0), VALUES(has_sub_thai)),
            is_uncensored = GREATEST(COALESCE(movies.is_uncensored, 0), VALUES(is_uncensored)),
            poster_path = COALESCE(movies.poster_path, VALUES(poster_path)),
            subtitle_path = COALESCE(movies.subtitle_path, VALUES(subtitle_path)),
            file_mtime = VALUES(file_mtime),
            file_date = VALUES(file_date),
            updated_at = VALUES(updated_at)
    """

    with get_db() as conn:
        cursor = conn.cursor()
        chunk_size = 100
        for i in range(0, len(insert_params), chunk_size):
            # Update file_path first if drive letter / UNC root changed so ON DUPLICATE KEY UPDATE preserves user data
            cursor.executemany(
                "UPDATE movies SET file_path = %s WHERE id = %s AND file_path != %s",
                update_params[i : i + chunk_size],
            )
            cursor.executemany(insert_sql, insert_params[i : i + chunk_size])


def get_setting(key, default=None):
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT value FROM settings WHERE `key` = %s", (key,))
        row = cursor.fetchone()
        return row['value'] if row else default
    finally:
        conn.close()


def set_setting(key, value):
    with get_db() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            INSERT INTO settings (`key`, value, updated_at) VALUES (%s, %s, CURRENT_TIMESTAMP)
            ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = CURRENT_TIMESTAMP
            """,
            (key, str(value)),
        )


if __name__ == '__main__':
    init_db()
    print("MySQL database initialized and migrated successfully.")
