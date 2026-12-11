import hmac
import re
import threading
import logging
import shutil
import uuid
from datetime import date
from pathlib import Path

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config, db, export, mailer, pipeline, review

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
app = FastAPI(title="Trợ lý cuộc họp")


def auth(authorization: str = Header(default="")):
    token = authorization.removeprefix("Bearer ").strip()
    if not config.APP_TOKEN or not hmac.compare_digest(token, config.APP_TOKEN):
        raise HTTPException(401, "Sai mã truy cập")


@app.on_event("startup")
def startup():
    db.init()
    # Việc đang dở khi server khởi động lại -> chạy tiếp
    for mid in db.meetings_with_status("queued", "transcribing", "writing"):
        pipeline.submit(pipeline.process, mid)


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/budget", dependencies=[Depends(auth)])
def get_budget():
    return pipeline.budget_status()


class BudgetIn(BaseModel):
    budget_usd: float


@app.put("/budget", dependencies=[Depends(auth)])
def set_budget(body: BudgetIn):
    db.set_setting("budget_usd", body.budget_usd)
    return pipeline.budget_status()


@app.post("/meetings", dependencies=[Depends(auth)])
def create_meeting(
    audio: UploadFile = File(...),
    title: str = Form(""),
    meeting_date: str = Form(""),
    participants: str = Form(""),  # phân tách bằng dấu phẩy hoặc xuống dòng
):
    status = pipeline.budget_status()
    if status["remaining_usd"] <= 0:
        raise HTTPException(402, "Đã hết ngân sách. Hãy tăng ngân sách trong phần Cài đặt.")
    mid = uuid.uuid4().hex[:12]
    path = config.AUDIO_DIR / f"{mid}{_ext(audio.filename)}"
    _save_upload(audio, path)
    db.create_meeting(
        id=mid, title=title.strip(), meeting_date=_date(meeting_date),
        participants=_names(participants), audio_path=str(path), status="queued", progress="Đang chờ xử lý",
        cost_usd=0, cost_detail=[], segments=[{"seq": 1, "path": str(path), "gap_before_sec": 0}],
    )
    pipeline.submit(pipeline.process, mid)
    return {"id": mid}


def _ext(filename: str | None) -> str:
    ext = Path(filename or "").suffix.lower()
    return ext if re.fullmatch(r"\.[a-z0-9]{1,5}", ext) else ".m4a"


def _names(participants: str) -> list[str]:
    return [p.strip() for p in participants.replace("\n", ",").split(",") if p.strip()]


def _date(s: str) -> str:
    try:
        return date.fromisoformat(s.strip()[:10]).isoformat()
    except ValueError:
        return date.today().isoformat()


def _save_upload(upload: UploadFile, path: Path):
    tmp = path.with_suffix(path.suffix + ".part")
    with tmp.open("wb") as f:
        shutil.copyfileobj(upload.file, f)
    if tmp.stat().st_size == 0:
        tmp.unlink()
        raise HTTPException(400, "File ghi âm rỗng")
    tmp.replace(path)


# ------------------------------------------------------------ ghi âm trực tiếp, tải lên từng đoạn ~5 phút
_seg_lock = threading.Lock()


class SessionIn(BaseModel):
    title: str = ""
    participants: str = ""
    meeting_date: str = ""


@app.post("/sessions", dependencies=[Depends(auth)])
def create_session(body: SessionIn):
    if pipeline.budget_status()["remaining_usd"] <= 0:
        raise HTTPException(402, "Đã hết ngân sách. Hãy tăng ngân sách trong phần Quản trị ngân sách.")
    mid = uuid.uuid4().hex[:12]
    (config.AUDIO_DIR / mid).mkdir(parents=True, exist_ok=True)
    db.create_meeting(
        id=mid, title=body.title.strip(), meeting_date=_date(body.meeting_date), participants=_names(body.participants),
        audio_path=str(config.AUDIO_DIR / mid), status="recording", progress="Đang ghi âm",
        cost_usd=0, cost_detail=[], segments=[],
    )
    return {"id": mid}


@app.put("/sessions/{mid}/segments/{seq}", dependencies=[Depends(auth)])
def upload_segment(mid: str, seq: int, audio: UploadFile = File(...), gap_before_sec: float = Form(0),
                   offset_sec: float = Form(0)):
    m = _get(mid)
    if m["status"] != "recording":
        raise HTTPException(409, "Cuộc họp đã kết thúc ghi âm")
    if not 1 <= seq <= 10000:
        raise HTTPException(400, "Số thứ tự đoạn không hợp lệ")
    path = config.AUDIO_DIR / mid / f"seg_{seq:04d}{_ext(audio.filename)}"
    _save_upload(audio, path)  # gửi lại cùng seq = ghi đè (an toàn khi mạng chập chờn)
    with _seg_lock:
        segs = [x for x in (db.get_meeting(mid).get("segments") or []) if x["seq"] != seq]
        segs.append({"seq": seq, "path": str(path), "gap_before_sec": max(0.0, gap_before_sec),
                     "offset_sec": offset_sec})
        db.update_meeting(mid, segments=sorted(segs, key=lambda x: x["seq"]))
    return {"ok": True, "seq": seq}


class FinishIn(BaseModel):
    seqs: list[int] | None = None  # các đoạn máy đã ghi; thiếu đoạn nào thì báo lại để gửi bù
    force: bool = False            # kết thúc với những đoạn server đang có


@app.post("/sessions/{mid}/finish", dependencies=[Depends(auth)])
def finish_session(mid: str, body: FinishIn):
    m = _get(mid)
    if m["status"] != "recording":
        return {"ok": True, "id": mid}  # đã kết thúc rồi (gọi lại khi mạng chập chờn)
    have = {x["seq"] for x in m.get("segments") or []}
    missing = sorted(set(body.seqs or []) - have)
    if missing and not body.force:
        raise HTTPException(409, {"message": "Còn đoạn chưa tải lên", "missing": missing})
    if not have:
        raise HTTPException(400, "Chưa có đoạn ghi âm nào trên server")
    db.update_meeting(mid, status="queued", progress="Đang chờ xử lý")
    pipeline.submit(pipeline.process, mid)
    return {"ok": True, "id": mid}


@app.get("/meetings", dependencies=[Depends(auth)])
def list_meetings():
    return db.list_meetings()


def _get(mid):
    m = db.get_meeting(mid)
    if not m:
        raise HTTPException(404, "Không tìm thấy cuộc họp")
    return m


@app.get("/meetings/{mid}", dependencies=[Depends(auth)])
def get_meeting(mid: str):
    m = _get(mid)
    m.pop("audio_path", None)
    m["copyright"] = export.copyright_line(m)
    m["gaps"] = (m.get("chunks") or {}).get("gaps") or []
    m["segments_uploaded"] = len(m.get("segments") or [])
    for f in ("chunks", "segments"):
        m.pop(f, None)
    return m


class MeetingPatch(BaseModel):
    title: str


@app.patch("/meetings/{mid}", dependencies=[Depends(auth)])
def patch_meeting(mid: str, body: MeetingPatch):
    """Sửa / bổ sung chủ đề cuộc họp bất cứ lúc nào (cập nhật cả biên bản)."""
    m = _get(mid)
    title = body.title.strip()
    if not title or len(title) > 300:
        raise HTTPException(400, "Chủ đề phải từ 1 đến 300 ký tự")
    fields = {"title": title}
    if m.get("minutes"):
        fields["minutes"] = {**m["minutes"], "title": title}
    db.update_meeting(mid, **fields)
    return {"ok": True, "title": title}


# ------------------------------------------------------------ rà soát & phê duyệt
class MinutesIn(BaseModel):
    minutes: review.Minutes


@app.put("/meetings/{mid}/minutes", dependencies=[Depends(auth)])
def save_draft(mid: str, body: MinutesIn):
    """Lưu bản nháp đang rà soát (tự động lưu khi sửa)."""
    m = _get(mid)
    if m["status"] != "review":
        raise HTTPException(409, "Chỉ sửa được biên bản đang chờ duyệt. Bấm 'Mở lại để chỉnh sửa' trước.")
    mn = review.to_dict(body.minutes)
    db.update_meeting(mid, minutes=mn, title=mn["title"].strip() or m["title"])
    return {"ok": True}


@app.post("/meetings/{mid}/approve", dependencies=[Depends(auth)])
def approve(mid: str, body: MinutesIn | None = None):
    """Phê duyệt: chuẩn hoá và chính thức lưu biên bản. Chỉ biên bản đã duyệt mới chia sẻ được."""
    m = _get(mid)
    if m["status"] != "review":
        raise HTTPException(409, "Biên bản không ở trạng thái chờ duyệt")
    mn = review.clean(body.minutes if body else review.Minutes(**m["minutes"]))
    if not mn["title"]:
        raise HTTPException(400, "Chủ đề cuộc họp không được để trống")
    db.update_meeting(mid, minutes=mn, title=mn["title"], status="done", progress="Đã phê duyệt",
                      approved_at=db.now())
    return {"ok": True}


@app.post("/meetings/{mid}/reopen", dependencies=[Depends(auth)])
def reopen(mid: str):
    """Mở lại biên bản đã duyệt để sửa; cần phê duyệt lại."""
    m = _get(mid)
    if m["status"] != "done" or not m.get("minutes"):
        raise HTTPException(409, "Chỉ mở lại được biên bản đã phê duyệt")
    db.update_meeting(mid, status="review", progress="Chờ rà soát & phê duyệt", approved_at=None)
    return {"ok": True}


def _approved(m: dict):
    if not m.get("minutes"):
        raise HTTPException(409, "Biên bản chưa sẵn sàng")
    if m["status"] != "done":
        raise HTTPException(409, "Biên bản chưa được phê duyệt — hãy rà soát và bấm Phê duyệt trước khi chia sẻ.")


@app.post("/meetings/{mid}/retry", dependencies=[Depends(auth)])
def retry(mid: str):
    m = _get(mid)
    if m["status"] != "failed":
        raise HTTPException(409, "Chỉ chạy lại được cuộc họp bị lỗi")
    db.update_meeting(mid, status="queued", progress="Đang chờ xử lý", error=None)
    pipeline.submit(pipeline.process, mid)
    return {"ok": True}


@app.post("/meetings/{mid}/regenerate", dependencies=[Depends(auth)])
def regenerate(mid: str):
    """Soạn lại biên bản từ transcript có sẵn (rẻ, không chép lời lại)."""
    m = _get(mid)
    if not m.get("transcript") or m["status"] not in ("done", "failed", "review"):
        raise HTTPException(409, "Chưa có transcript hoặc đang xử lý")
    db.update_meeting(mid, status="writing", progress="Đang soạn lại biên bản")
    pipeline.submit(pipeline.regenerate, mid)
    return {"ok": True}


@app.delete("/meetings/{mid}", dependencies=[Depends(auth)])
def delete(mid: str):
    m = _get(mid)
    if m["status"] in ("queued", "transcribing", "writing"):
        raise HTTPException(409, "Đang xử lý, không xoá được")
    db.add_deleted_spent(m.get("cost_usd") or 0)
    for seg in m.get("segments") or []:
        Path(seg["path"]).unlink(missing_ok=True)
    p = Path(m["audio_path"] or "")
    if p.is_dir():
        shutil.rmtree(p, ignore_errors=True)
    elif m["audio_path"]:
        p.unlink(missing_ok=True)
    shutil.rmtree(pipeline.work_dir(mid), ignore_errors=True)
    db.delete_meeting(mid)
    return {"ok": True}


@app.get("/meetings/{mid}/docx", dependencies=[Depends(auth)])
def docx(mid: str):
    m = _get(mid)
    _approved(m)
    return Response(
        export.to_docx(m),
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={"Content-Disposition": f'attachment; filename="bien-ban-{mid}.docx"'},
    )


@app.get("/meetings/{mid}/markdown", dependencies=[Depends(auth)])
def markdown(mid: str):
    m = _get(mid)
    _approved(m)
    return PlainTextResponse(export.to_markdown(m))


class EmailIn(BaseModel):
    to: list[str]
    note: str = ""


@app.post("/meetings/{mid}/email", dependencies=[Depends(auth)])
def email(mid: str, body: EmailIn):
    if not config.EMAIL_ENABLED:
        raise HTTPException(400, "Server chưa cấu hình gửi email (SMTP).")
    m = _get(mid)
    _approved(m)
    to = [e.strip() for e in body.to if e.strip()]
    if not to or len(to) > 20 or not all(mailer.EMAIL_RE.match(e) for e in to):
        raise HTTPException(400, "Địa chỉ email không hợp lệ")
    try:
        mailer.send_minutes(m, to, body.note)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Gửi email thất bại: {e}") from e
    return {"ok": True, "sent_to": to}


# Bản web (dùng trên iPhone/iPad/máy tính qua trình duyệt). Khai báo SAU cùng để API được ưu tiên.
app.mount("/", StaticFiles(directory=Path(__file__).parent / "web", html=True), name="web")
