"""Xử lý cuộc họp: audio -> transcript (có tên người nói) -> biên bản JSON.

Chi phí của MỖI lần gọi API được cộng dồn vào cuộc họp ngay khi phát sinh,
kể cả khi các bước sau bị lỗi, để báo cáo ngân sách luôn chính xác.
"""
import json
import logging
import re
import shutil
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from google import genai
from google.genai import types

from . import config, db
from .pricing import usage_cost

log = logging.getLogger("pipeline")
_executor = ThreadPoolExecutor(max_workers=1)  # xử lý tuần tự: VPS nhỏ, tránh vượt rate limit
_client = None


def _sleep(sec: float):
    time.sleep(sec)


def client():
    global _client
    if _client is None:
        _client = genai.Client(api_key=config.GEMINI_API_KEY)
    return _client


# ---------------------------------------------------------------- audio

def probe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True,
    ).stdout.strip()
    try:
        return float(out)
    except ValueError:
        pass
    # File ghi từ trình duyệt (webm/mp4 phân mảnh) thường không ghi thời lượng -> giải mã để đo
    err = subprocess.run(
        ["ffmpeg", "-hide_banner", "-i", str(path), "-vn", "-f", "null", "-"],
        capture_output=True, text=True,
    ).stderr
    times = re.findall(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)", err)
    if not times:
        return 0.0
    h, m, sec = times[-1]
    return int(h) * 3600 + int(m) * 60 + float(sec)


def split_audio(src: Path, workdir: Path) -> list[Path]:
    """Chuyển về mono 16kHz Opus 24kbps (đủ cho giọng nói, file rất nhẹ) và cắt đoạn."""
    pattern = workdir / "part_%03d.ogg"
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
         "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "24k",
         "-f", "segment", "-segment_time", str(config.CHUNK_MINUTES * 60),
         "-reset_timestamps", "1", str(pattern)],
        check=True,
    )
    return sorted(workdir.glob("part_*.ogg"))


# ---------------------------------------------------------------- gemini helpers

def _record_cost(mid: str, step: str, model: str, usage):
    c = usage_cost(model, usage)
    c["step"] = step
    m = db.get_meeting(mid)
    detail = (m.get("cost_detail") or []) + [c]
    db.update_meeting(mid, cost_usd=(m.get("cost_usd") or 0) + c["usd"], cost_detail=detail)


def _generate(mid: str, step: str, model: str, contents, cfg: types.GenerateContentConfig, retries=3):
    last = None
    for attempt in range(retries):
        try:
            resp = client().models.generate_content(model=model, contents=contents, config=cfg)
            _record_cost(mid, step, model, resp.usage_metadata)
            if not resp.text:
                raise RuntimeError(f"Gemini trả về rỗng ({step})")
            return resp.text
        except Exception as e:  # noqa: BLE001 — retry mọi lỗi tạm thời
            last = e
            if cfg.thinking_config is not None and "thinking" in str(e).lower():
                # Model không hỗ trợ mức thinking này -> dùng mặc định của model
                cfg = cfg.model_copy(update={"thinking_config": None})
                continue
            log.warning("%s attempt %d failed: %s", step, attempt + 1, e)
            _sleep(5 * (attempt + 1) ** 2)
    raise last


def _upload(path: Path):
    f = client().files.upload(file=str(path), config={"mime_type": "audio/ogg"})
    while f.state and f.state.name == "PROCESSING":
        _sleep(2)
        f = client().files.get(name=f.name)
    if f.state and f.state.name == "FAILED":
        raise RuntimeError("Gemini không xử lý được file audio")
    return f


# ---------------------------------------------------------------- prompts

TRANSCRIBE_PROMPT = """Bạn là thư ký cuộc họp chuyên nghiệp. Hãy chép lại NGUYÊN VĂN đoạn ghi âm cuộc họp này (đoạn {idx}/{total}, bắt đầu ở phút {offset}).

Yêu cầu:
- Ngôn ngữ chính là tiếng Việt; giữ nguyên thuật ngữ/từ tiếng Anh nếu người nói dùng.
- Mỗi lượt nói một dòng theo định dạng: [mm:ss] Tên người nói: nội dung
  (mm:ss tính từ đầu CUỘC HỌP, tức là cộng thêm {offset} phút).
- Phân biệt người nói theo giọng. Nếu biết tên (người đó tự giới thiệu, được gọi tên, hoặc khớp danh sách tham dự) thì dùng tên; nếu không, dùng "Người nói 1", "Người nói 2"...
- Danh sách người tham dự (có thể chưa đầy đủ): {participants}
- Bỏ các từ đệm vô nghĩa (ừm, à...), không tóm tắt, không thêm bình luận.
- Đoạn [không nghe rõ] thì ghi đúng như vậy.
{context}"""

CONTEXT_TMPL = """
Ngữ cảnh đoạn trước (để giữ nhất quán tên người nói, KHÔNG chép lại):
---
{tail}
---"""

MINUTES_PROMPT = """Bạn là thư ký điều hành giàu kinh nghiệm. Dựa trên bản ghi cuộc họp dưới đây, hãy lập BIÊN BẢN CUỘC HỌP chuyên nghiệp, rõ ràng, đầy đủ bằng tiếng Việt.

Thông tin đã biết:
- Tiêu đề do người dùng nhập (có thể trống): {title}
- Ngày họp: {date}
- Thời lượng: {duration} phút
- Người tham dự đã biết: {participants}

Yêu cầu:
- "title": chủ đề cuộc họp, ngắn gọn, chính xác (dùng tiêu đề người dùng nếu phù hợp).
- "participants": tất cả người tham gia xuất hiện trong bản ghi + danh sách đã biết; kèm vai trò/đơn vị nếu được nhắc tới. Nếu chỉ có nhãn "Người nói N", giữ nguyên nhãn.
- "summary": tóm tắt điều hành 3–5 câu.
- "shared_info": GOM theo CHỦ ĐỀ; trong mỗi chủ đề liệt kê theo TỪNG NGƯỜI CHIA SẺ với các ý chính (ngắn gọn, đủ số liệu, mốc thời gian, tên riêng). Không bịa thông tin.
- "decisions": các quyết định/thống nhất đã chốt.
- "action_items": mọi việc cần làm tiếp theo. "title" ngắn; "description" mô tả cụ thể đầu ra mong muốn; "pic" là người phụ trách (nếu không rõ ghi "Chưa xác định"); "deadline" dạng dd/mm/yyyy nếu suy ra được từ ngày họp (ví dụ "thứ Sáu tuần này"), nếu không ghi "Chưa xác định".
- "open_issues": vấn đề còn bỏ ngỏ cần bàn tiếp (nếu có).

BẢN GHI:
{transcript}"""

MINUTES_SCHEMA = {
    "type": "object",
    "properties": {
        "title": {"type": "string"},
        "summary": {"type": "string"},
        "participants": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"name": {"type": "string"}, "role": {"type": "string"}},
                "required": ["name"],
            },
        },
        "shared_info": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "topic": {"type": "string"},
                    "contributions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "speaker": {"type": "string"},
                                "points": {"type": "array", "items": {"type": "string"}},
                            },
                            "required": ["speaker", "points"],
                        },
                    },
                },
                "required": ["topic", "contributions"],
            },
        },
        "decisions": {"type": "array", "items": {"type": "string"}},
        "action_items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "description": {"type": "string"},
                    "pic": {"type": "string"},
                    "deadline": {"type": "string"},
                },
                "required": ["title", "description", "pic", "deadline"],
            },
        },
        "open_issues": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["title", "summary", "participants", "shared_info", "decisions", "action_items"],
}


# ---------------------------------------------------------------- steps

def transcribe(mid: str, audio: Path, participants: list[str]) -> str:
    work = Path(tempfile.mkdtemp(prefix=f"mt_{mid}_"))
    try:
        parts = split_audio(audio, work)
        texts: list[str] = []
        for i, part in enumerate(parts):
            db.update_meeting(mid, status="transcribing", progress=f"Đang chép lời đoạn {i + 1}/{len(parts)}")
            f = _upload(part)
            try:
                tail = texts[-1][-2000:] if texts else ""
                prompt = TRANSCRIBE_PROMPT.format(
                    idx=i + 1, total=len(parts), offset=i * config.CHUNK_MINUTES,
                    participants=", ".join(participants) or "(không có)",
                    context=CONTEXT_TMPL.format(tail=tail) if tail else "",
                )
                text = _generate(
                    mid, f"transcribe {i + 1}/{len(parts)}", config.TRANSCRIBE_MODEL, [f, prompt],
                    types.GenerateContentConfig(
                        max_output_tokens=32768,
                        thinking_config=types.ThinkingConfig(thinking_level="MINIMAL"),
                    ),
                )
                texts.append(text.strip())
            finally:
                try:
                    client().files.delete(name=f.name)
                except Exception:  # noqa: BLE001
                    pass
        return "\n".join(texts)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def write_minutes(mid: str) -> dict:
    m = db.get_meeting(mid)
    db.update_meeting(mid, status="writing", progress="Đang soạn biên bản")
    prompt = MINUTES_PROMPT.format(
        title=m.get("title") or "(trống)",
        date=m.get("meeting_date") or "",
        duration=round((m.get("duration_sec") or 0) / 60),
        participants=", ".join(m.get("participants") or []) or "(không có)",
        transcript=m["transcript"],
    )
    text = _generate(
        mid, "minutes", config.MINUTES_MODEL, prompt,
        types.GenerateContentConfig(
            response_mime_type="application/json",
            response_json_schema=MINUTES_SCHEMA,
            max_output_tokens=32768,
            thinking_config=types.ThinkingConfig(thinking_level="LOW"),
        ),
    )
    minutes = json.loads(text)
    for i, a in enumerate(minutes.get("action_items", []), 1):
        a["no"] = i
    return minutes


def _finish(mid: str, minutes: dict):
    remaining = budget_status()["remaining_usd"]
    db.update_meeting(mid, minutes=minutes, status="done", progress="Hoàn tất", error=None,
                      remaining_after_usd=remaining)


def process(mid: str):
    try:
        m = db.get_meeting(mid)
        audio = Path(m["audio_path"])
        if not m.get("duration_sec"):
            db.update_meeting(mid, duration_sec=probe_duration(audio))
        if not m.get("transcript"):
            transcript = transcribe(mid, audio, m.get("participants") or [])
            db.update_meeting(mid, transcript=transcript)
        _finish(mid, write_minutes(mid))
    except Exception as e:  # noqa: BLE001
        log.exception("process %s failed", mid)
        db.update_meeting(mid, status="failed", progress="Lỗi", error=str(e)[:1000])


def regenerate(mid: str):
    try:
        _finish(mid, write_minutes(mid))
    except Exception as e:  # noqa: BLE001
        log.exception("regenerate %s failed", mid)
        db.update_meeting(mid, status="failed", progress="Lỗi", error=str(e)[:1000])


def submit(fn, mid: str):
    _executor.submit(fn, mid)


# ---------------------------------------------------------------- budget

def budget_status() -> dict:
    from datetime import datetime, timezone

    budget = float(db.get_setting("budget_usd", config.BUDGET_USD))
    spent = db.total_spent()
    month_start = datetime.now(timezone.utc).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    month = db.total_spent(since=month_start.isoformat(timespec="seconds"))
    return {
        "budget_usd": budget,
        "spent_usd": round(spent, 6),
        "remaining_usd": round(budget - spent, 6),
        "spent_this_month_usd": round(month, 6),
        "usd_vnd": config.USD_VND,
        "transcribe_model": config.TRANSCRIBE_MODEL,
        "minutes_model": config.MINUTES_MODEL,
        "email_enabled": config.EMAIL_ENABLED,
        "email_from": config.SMTP_FROM,
        "deleted_spent_usd": round(float(db.get_setting("deleted_spent", 0) or 0), 6),
    }
