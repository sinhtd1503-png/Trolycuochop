"""Xử lý cuộc họp: audio -> transcript (có tên người nói) -> biên bản JSON.

Chi phí của MỖI lần gọi API được cộng dồn vào cuộc họp ngay khi phát sinh,
kể cả khi các bước sau bị lỗi, để báo cáo ngân sách luôn chính xác.
"""
import json
import logging
import random
import re
import shutil
import subprocess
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


# Lỗi tạm thời của Gemini (quá tải, giới hạn tốc độ, lỗi máy chủ) -> thử lại, chờ tăng dần.
TRANSIENT_CODES = {408, 429, 500, 502, 503, 504}
BACKOFF_SEC = [10, 20, 40, 80, 160, 180]  # 6 lần thử lại, tối đa 3 phút/lần (~8 phút tổng)


class EmptyResponse(RuntimeError):
    """Gemini trả về rỗng — thường là tạm thời, thử lại được."""


def is_transient(e: Exception) -> bool:
    if isinstance(e, EmptyResponse):
        return True
    code = getattr(e, "code", None)
    if isinstance(code, int):
        return code in TRANSIENT_CODES
    text = f"{type(e).__name__} {e}".upper()
    return isinstance(e, (ConnectionError, TimeoutError)) or any(
        k in text for k in ("UNAVAILABLE", "RESOURCE_EXHAUSTED", "DEADLINE_EXCEEDED", "OVERLOADED",
                            "TIMEOUT", "CONNECTERROR", "CONNECTIONERROR", "REMOTEPROTOCOLERROR"))


def with_retry(mid: str, label: str, fn):
    """Gọi fn(); lỗi tạm thời thì chờ 10s, 20s, 40s, 80s, 160s, 180s rồi thử lại. Lỗi khác ném ra ngay."""
    for attempt in range(len(BACKOFF_SEC) + 1):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001
            if not is_transient(e) or attempt == len(BACKOFF_SEC):
                raise
            delay = BACKOFF_SEC[attempt] * random.uniform(0.9, 1.1)
            log.warning("%s: lỗi tạm thời (%s), thử lại sau %.0fs (%d/%d)", label, e, delay, attempt + 1, len(BACKOFF_SEC))
            db.update_meeting(mid, progress=f"{label}: Gemini đang bận ({getattr(e, 'code', '') or 'mạng'}), "
                                            f"thử lại sau {delay:.0f}s (lần {attempt + 1}/{len(BACKOFF_SEC)})")
            _sleep(delay)


def _call(mid: str, step: str, model: str, contents, cfg: types.GenerateContentConfig) -> str:
    try:
        resp = client().models.generate_content(model=model, contents=contents, config=cfg)
    except Exception as e:  # noqa: BLE001
        if cfg.thinking_config is not None and "thinking" in str(e).lower():
            # Model không hỗ trợ mức thinking này -> dùng mặc định của model
            resp = client().models.generate_content(
                model=model, contents=contents, config=cfg.model_copy(update={"thinking_config": None}))
        else:
            raise
    _record_cost(mid, step, model, resp.usage_metadata)
    if not resp.text:
        raise EmptyResponse(f"Gemini trả về rỗng ({step})")
    return resp.text


def _generate(mid: str, step: str, models: list[str], contents, cfg: types.GenerateContentConfig) -> str:
    """Thử model chính (kèm retry); vẫn lỗi tạm thời thì chuyển sang model dự phòng."""
    models = list(dict.fromkeys(m for m in models if m))
    for i, model in enumerate(models):
        try:
            return with_retry(mid, step, lambda: _call(mid, step, model, contents, cfg))
        except Exception as e:  # noqa: BLE001
            if i < len(models) - 1 and is_transient(e):
                log.warning("%s: %s vẫn lỗi (%s) -> chuyển sang model dự phòng %s", step, model, e, models[i + 1])
                db.update_meeting(mid, progress=f"{step}: chuyển sang model dự phòng {models[i + 1]}")
                continue
            raise


def _upload(mid: str, path: Path):
    def once():
        f = client().files.upload(file=str(path), config={"mime_type": "audio/ogg"})
        while f.state and f.state.name == "PROCESSING":
            _sleep(2)
            f = client().files.get(name=f.name)
        if f.state and f.state.name == "FAILED":
            raise RuntimeError("Gemini không xử lý được file audio")
        return f
    return with_retry(mid, "Tải audio lên Gemini", once)


# ---------------------------------------------------------------- prompts

TRANSCRIBE_PROMPT = """Bạn là thư ký cuộc họp chuyên nghiệp. Hãy chép lại NGUYÊN VĂN đoạn ghi âm cuộc họp này (đoạn {idx}/{total}, bắt đầu ở mốc {offset} của cuộc họp).

Yêu cầu:
- Ngôn ngữ chính là tiếng Việt; giữ nguyên thuật ngữ/từ tiếng Anh nếu người nói dùng.
- Mỗi lượt nói một dòng theo định dạng: [mm:ss] Tên người nói: nội dung
  (thời gian tính từ đầu CUỘC HỌP, tức là cộng thêm {offset} vào thời gian trong đoạn này; quá 60 phút thì ghi h:mm:ss).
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
- "open_issues": vấn đề còn bỏ ngỏ cần bàn tiếp (nếu có). Nếu bản ghi có dòng "⚠ [MẤT GHI ÂM ...]", thêm vào đây một ý: "Mất ghi âm từ <mốc> (khoảng <thời lượng>) — nội dung đoạn này không có trong biên bản".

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

GAP_MIN_SEC = 2  # khoảng mất ghi âm nhỏ hơn mức này coi như liền mạch


def fmt_ts(sec: float) -> str:
    sec = int(round(sec))
    h, m, s_ = sec // 3600, sec // 60 % 60, sec % 60
    return f"{h}:{m:02d}:{s_:02d}" if h else f"{m:02d}:{s_:02d}"


def work_dir(mid: str) -> Path:
    return config.DATA_DIR / "work" / mid


def meeting_segments(m: dict) -> list[dict]:
    """Các file ghi âm của cuộc họp theo thứ tự. File tải lên một lần = 1 đoạn."""
    segs = m.get("segments")
    if segs:
        return sorted(segs, key=lambda x: x["seq"])
    return [{"seq": 1, "path": m["audio_path"], "gap_before_sec": 0}]


def encode_run(paths: list[Path], workdir: Path, prefix: str) -> list[Path]:
    """Ghép các file liền mạch, chuyển về mono 16kHz Opus 24kbps (nhẹ, đủ cho giọng nói) và cắt đoạn."""
    args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
    for p in paths:
        args += ["-i", str(p)]
    n = len(paths)
    filt = "".join(f"[{i}:a]aresample=16000,aformat=channel_layouts=mono[a{i}];" for i in range(n))
    filt += "".join(f"[a{i}]" for i in range(n)) + f"concat=n={n}:v=0:a=1[out]"
    args += ["-filter_complex", filt, "-map", "[out]", "-c:a", "libopus", "-b:a", "24k",
             "-f", "segment", "-segment_time", str(config.CHUNK_MINUTES * 60), "-reset_timestamps", "1",
             str(workdir / f"{prefix}_%03d.ogg")]
    subprocess.run(args, check=True)
    return sorted(workdir.glob(f"{prefix}_*.ogg"))


def build_plan(mid: str, m: dict) -> dict:
    """Chia cuộc họp thành các đoạn để chép lời. Giữ lại kết quả các đoạn đã xong (nếu kế hoạch không đổi)."""
    old = m.get("chunks") or {}
    work = work_dir(mid)
    if (old.get("chunk_minutes") == config.CHUNK_MINUTES and old.get("items")
            and all((work / it["file"]).exists() or it.get("text") is not None for it in old["items"])):
        return old  # làm tiếp kế hoạch cũ
    done = {it["key"]: it["text"] for it in old.get("items", []) if it.get("text") is not None} \
        if old.get("chunk_minutes") == config.CHUNK_MINUTES else {}

    work.mkdir(parents=True, exist_ok=True)
    # Nhóm các file liền mạch thành "run"; giữa 2 run là một khoảng mất ghi âm
    runs: list[dict] = []
    for seg in meeting_segments(m):
        gap = float(seg.get("gap_before_sec") or 0)
        if not runs or gap >= GAP_MIN_SEC:
            runs.append({"gap": gap if runs or gap >= GAP_MIN_SEC else 0.0, "paths": []})
        runs[-1]["paths"].append(Path(seg["path"]))

    items, gaps, t = [], [], 0.0
    for r, run in enumerate(runs):
        if run["gap"]:
            gaps.append({"at": round(t, 1), "sec": round(run["gap"], 1)})
            t += run["gap"]
        for k, part in enumerate(encode_run(run["paths"], work, f"r{r:02d}")):
            key = f"r{r}p{k}"
            d = probe_duration(part)
            items.append({"key": key, "file": part.name, "offset": round(t, 1), "duration": round(d, 1),
                          "gap_before": round(run["gap"], 1) if k == 0 else 0, "text": done.get(key)})
            t += d
    plan = {"chunk_minutes": config.CHUNK_MINUTES, "items": items, "gaps": gaps, "total_sec": round(t, 1)}
    db.update_meeting(mid, chunks=plan, duration_sec=t)
    return plan


def assemble_transcript(plan: dict) -> str:
    lines = []
    for it in plan["items"]:
        if it.get("gap_before"):
            start = it["offset"] - it["gap_before"]
            lines.append(f"[{fmt_ts(start)}] ⚠ [MẤT GHI ÂM khoảng {fmt_ts(it['gap_before'])} "
                         f"(từ {fmt_ts(start)} đến {fmt_ts(it['offset'])}) — micro bị ngắt]")
        lines.append((it.get("text") or "").strip())
    return "\n".join(x for x in lines if x)


def transcribe(mid: str, m: dict) -> str:
    plan = build_plan(mid, m)
    items = plan["items"]
    participants = ", ".join(m.get("participants") or []) or "(không có)"
    n = len(items)
    for i, it in enumerate(items):
        if it.get("text") is not None:
            continue  # đoạn này đã chép xong ở lần chạy trước
        label = f"transcribe {i + 1}/{n}"
        db.update_meeting(mid, status="transcribing", progress=f"Đang chép lời đoạn {i + 1}/{n}")
        f = _upload(mid, work_dir(mid) / it["file"])
        try:
            prev = items[i - 1].get("text") if i else ""
            prompt = TRANSCRIBE_PROMPT.format(
                idx=i + 1, total=n, offset=fmt_ts(it["offset"]), participants=participants,
                context=CONTEXT_TMPL.format(tail=prev[-2000:]) if prev else "",
            )
            text = _generate(
                mid, label, [config.TRANSCRIBE_MODEL, config.TRANSCRIBE_FALLBACK_MODEL], [f, prompt],
                types.GenerateContentConfig(
                    max_output_tokens=32768,
                    thinking_config=types.ThinkingConfig(thinking_level="MINIMAL"),
                ),
            )
        finally:
            try:
                client().files.delete(name=f.name)
            except Exception:  # noqa: BLE001
                pass
        it["text"] = text.strip()
        db.update_meeting(mid, chunks=plan)  # lưu ngay: lỗi ở đoạn sau không làm mất đoạn này
    return assemble_transcript(plan)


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
        mid, "minutes", [config.MINUTES_MODEL, config.MINUTES_FALLBACK_MODEL], prompt,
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
    # Bản nháp: người dùng rà soát, sửa lỗi nhỏ rồi mới phê duyệt (status "done")
    db.update_meeting(mid, minutes=minutes, minutes_ai=minutes, status="review", progress="Chờ rà soát & phê duyệt",
                      error=None, approved_at=None, remaining_after_usd=remaining)


def process(mid: str):
    try:
        m = db.get_meeting(mid)
        if not m.get("transcript"):
            db.update_meeting(mid, transcript=transcribe(mid, m))
        _finish(mid, write_minutes(mid))
        # Thành công: xoá file tạm. File ghi âm gốc vẫn giữ (chỉ xoá khi xoá cuộc họp).
        shutil.rmtree(work_dir(mid), ignore_errors=True)
    except Exception as e:  # noqa: BLE001
        log.exception("process %s failed", mid)
        m = db.get_meeting(mid) or {}
        items = (m.get("chunks") or {}).get("items") or []
        done = sum(1 for it in items if it.get("text") is not None)
        kept = f" Đã lưu {done}/{len(items)} đoạn chép lời — bấm Thử lại để làm tiếp phần còn lại." if items else ""
        db.update_meeting(mid, status="failed", progress="Lỗi", error=(str(e)[:900] + kept))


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
