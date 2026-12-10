import json
import os
from datetime import date
from pathlib import Path

DATA_DIR = Path(os.getenv("DATA_DIR", "/data"))
AUDIO_DIR = DATA_DIR / "audio"
DB_PATH = DATA_DIR / "meetings.db"

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
APP_TOKEN = os.getenv("APP_TOKEN", "")
BUDGET_USD = float(os.getenv("BUDGET_USD", "10"))
USD_VND = float(os.getenv("USD_VND", "26000"))
TRANSCRIBE_MODEL = os.getenv("TRANSCRIBE_MODEL", "gemini-3.5-flash-lite")
MINUTES_MODEL = os.getenv("MINUTES_MODEL", "gemini-3.8-flash")
# Model dự phòng khi model chính quá tải (503/429/500) sau khi đã thử lại. Để trống = không dùng.
TRANSCRIBE_FALLBACK_MODEL = os.getenv("TRANSCRIBE_FALLBACK_MODEL", "gemini-3.1-flash-lite")
MINUTES_FALLBACK_MODEL = os.getenv("MINUTES_FALLBACK_MODEL", "gemini-3.5-flash-lite")
CHUNK_MINUTES = int(os.getenv("CHUNK_MINUTES", "20"))

# Gửi biên bản qua email (tuỳ chọn). Gmail: smtp.gmail.com, 587, dùng "Mật khẩu ứng dụng".
SMTP_HOST = os.getenv("SMTP_HOST") or "smtp.gmail.com"
SMTP_PORT = int(os.getenv("SMTP_PORT") or "587")
SMTP_USER = os.getenv("SMTP_USER") or ""  # email Gmail dùng để gửi — chỉ đặt trong .env trên VPS
SMTP_PASSWORD = (os.getenv("SMTP_PASSWORD") or "").replace(" ", "")
SMTP_FROM = os.getenv("SMTP_FROM") or SMTP_USER
SMTP_FROM_NAME = os.getenv("SMTP_FROM_NAME") or "SinhTD"
EMAIL_ENABLED = bool(SMTP_HOST and SMTP_FROM and SMTP_PASSWORD)

# Chủ sở hữu bản quyền, in ở chân mọi biên bản
COPYRIGHT_OWNER = os.getenv("COPYRIGHT_OWNER") or "SinhTD"

# Giá Gemini API (Standard paid tier), USD / 1M token, tra cứu 12/2026.
# Mỗi model là danh sách (áp dụng_từ_ngày, giá) — giá mới nhất có ngày <= hôm nay được dùng.
_DEFAULT_PRICES: dict[str, list[tuple[str, dict]]] = {
    "gemini-3.5-flash-lite": [("2000-01-01", {"in_text": 0.30, "in_audio": 0.30, "out": 2.50})],
    "gemini-3.1-flash-lite": [("2000-01-01", {"in_text": 0.25, "in_audio": 0.50, "out": 1.50})],
    "gemini-2.5-flash-lite": [("2000-01-01", {"in_text": 0.10, "in_audio": 0.30, "out": 0.40})],
    "gemini-3.8-flash": [
        ("2000-01-01", {"in_text": 0.75, "in_audio": 0.75, "out": 3.75}),  # giá khuyến mãi đến 31/12/2026
        ("2027-01-01", {"in_text": 1.50, "in_audio": 1.50, "out": 7.50}),
    ],
    "gemini-3.6-flash": [
        ("2000-01-01", {"in_text": 0.75, "in_audio": 0.75, "out": 3.75}),
        ("2027-01-01", {"in_text": 1.50, "in_audio": 1.50, "out": 7.50}),
    ],
}
_OVERRIDES: dict[str, dict] = json.loads(os.getenv("PRICES_JSON", "{}") or "{}")
# Model lạ không có trong bảng: tính theo mức đắt để không bao giờ báo thiếu chi phí.
_FALLBACK = {"in_text": 2.0, "in_audio": 2.0, "out": 12.0}


def price_for(model: str, today: date | None = None) -> dict:
    if model in _OVERRIDES:
        return _OVERRIDES[model]
    today = today or date.today()
    current = _FALLBACK
    for start, p in _DEFAULT_PRICES.get(model, []):
        if date.fromisoformat(start) <= today:
            current = p
    return current
