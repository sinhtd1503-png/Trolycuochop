import json
import sqlite3
import threading
from datetime import datetime, timezone

from . import config

_lock = threading.Lock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY,
    title TEXT,
    meeting_date TEXT,
    participants TEXT,          -- JSON list tên người tham dự do người dùng nhập
    audio_path TEXT,
    duration_sec REAL DEFAULT 0,
    status TEXT,                -- queued | transcribing | writing | done | failed
    progress TEXT,
    error TEXT,
    transcript TEXT,
    minutes TEXT,               -- JSON biên bản
    cost_usd REAL DEFAULT 0,
    cost_detail TEXT,           -- JSON list từng lần gọi API
    segments TEXT,              -- JSON list các file ghi âm (ghi trực tiếp: mỗi đoạn ~5 phút)
    minutes_ai TEXT,            -- JSON bản biên bản gốc do AI soạn (để khôi phục khi rà soát)
    approved_at TEXT,           -- thời điểm phê duyệt; NULL = chưa phê duyệt
    chunks TEXT,                -- JSON kế hoạch chép lời + kết quả TỪNG đoạn (để làm tiếp khi lỗi)
    remaining_after_usd REAL,
    created_at TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
"""

JSON_FIELDS = ("participants", "minutes", "minutes_ai", "cost_detail", "segments", "chunks")


def _conn():
    c = sqlite3.connect(config.DB_PATH, check_same_thread=False)
    c.row_factory = sqlite3.Row
    return c


def init():
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    config.AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    with _lock, _conn() as c:
        c.executescript(SCHEMA)
        # Nâng cấp DB cũ trên VPS: thêm cột còn thiếu
        cols = {r[1] for r in c.execute("PRAGMA table_info(meetings)")}
        for col in ("segments", "chunks", "minutes_ai", "approved_at"):
            if col not in cols:
                c.execute(f"ALTER TABLE meetings ADD COLUMN {col} TEXT")


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _row(r):
    if r is None:
        return None
    d = dict(r)
    for f in JSON_FIELDS:
        d[f] = json.loads(d[f]) if d.get(f) else None
    return d


def create_meeting(**fields):
    fields.setdefault("created_at", now())
    fields["updated_at"] = fields["created_at"]
    for f in JSON_FIELDS:
        if f in fields and fields[f] is not None:
            fields[f] = json.dumps(fields[f], ensure_ascii=False)
    cols = ",".join(fields)
    qs = ",".join("?" * len(fields))
    with _lock, _conn() as c:
        c.execute(f"INSERT INTO meetings ({cols}) VALUES ({qs})", list(fields.values()))


def update_meeting(mid, **fields):
    fields["updated_at"] = now()
    for f in JSON_FIELDS:
        if f in fields and fields[f] is not None:
            fields[f] = json.dumps(fields[f], ensure_ascii=False)
    sets = ",".join(f"{k}=?" for k in fields)
    with _lock, _conn() as c:
        c.execute(f"UPDATE meetings SET {sets} WHERE id=?", [*fields.values(), mid])


def get_meeting(mid):
    with _lock, _conn() as c:
        return _row(c.execute("SELECT * FROM meetings WHERE id=?", (mid,)).fetchone())


def list_meetings():
    with _lock, _conn() as c:
        rows = c.execute(
            "SELECT id,title,meeting_date,duration_sec,status,progress,cost_usd,created_at,approved_at "
            "FROM meetings ORDER BY created_at DESC"
        ).fetchall()
    return [dict(r) for r in rows]


def meetings_with_status(*statuses):
    q = ",".join("?" * len(statuses))
    with _lock, _conn() as c:
        return [r["id"] for r in c.execute(f"SELECT id FROM meetings WHERE status IN ({q})", statuses)]


def delete_meeting(mid):
    with _lock, _conn() as c:
        c.execute("DELETE FROM meetings WHERE id=?", (mid,))


def total_spent(since: str | None = None) -> float:
    q, args = "SELECT COALESCE(SUM(cost_usd),0) FROM meetings", []
    if since:
        q += " WHERE created_at >= ?"
        args.append(since)
    with _lock, _conn() as c:
        spent = c.execute(q, args).fetchone()[0]
        # Chi phí của các cuộc họp đã xoá vẫn phải tính vào ngân sách
        if not since:
            r = c.execute("SELECT value FROM settings WHERE key='deleted_spent'").fetchone()
            spent += float(r[0]) if r else 0.0
    return float(spent)


def add_deleted_spent(usd: float):
    with _lock, _conn() as c:
        r = c.execute("SELECT value FROM settings WHERE key='deleted_spent'").fetchone()
        cur = float(r[0]) if r else 0.0
        c.execute("INSERT OR REPLACE INTO settings VALUES ('deleted_spent', ?)", (str(cur + usd),))


def get_setting(key, default=None):
    with _lock, _conn() as c:
        r = c.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return r[0] if r else default


def set_setting(key, value):
    with _lock, _conn() as c:
        c.execute("INSERT OR REPLACE INTO settings VALUES (?, ?)", (key, str(value)))
