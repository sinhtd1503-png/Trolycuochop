import hmac
import logging
import shutil
import uuid
from datetime import date
from pathlib import Path

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config, db, export, mailer, pipeline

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
    ext = Path(audio.filename or "a.m4a").suffix or ".m4a"
    path = config.AUDIO_DIR / f"{mid}{ext}"
    with path.open("wb") as f:
        shutil.copyfileobj(audio.file, f)
    names = [p.strip() for p in participants.replace("\n", ",").split(",") if p.strip()]
    db.create_meeting(
        id=mid, title=title.strip(), meeting_date=meeting_date or date.today().isoformat(),
        participants=names, audio_path=str(path), status="queued", progress="Đang chờ xử lý",
        cost_usd=0, cost_detail=[],
    )
    pipeline.submit(pipeline.process, mid)
    return {"id": mid}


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
    if not m.get("transcript") or m["status"] not in ("done", "failed"):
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
    Path(m["audio_path"]).unlink(missing_ok=True)
    db.delete_meeting(mid)
    return {"ok": True}


@app.get("/meetings/{mid}/docx", dependencies=[Depends(auth)])
def docx(mid: str):
    m = _get(mid)
    if not m.get("minutes"):
        raise HTTPException(409, "Biên bản chưa sẵn sàng")
    return Response(
        export.to_docx(m),
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={"Content-Disposition": f'attachment; filename="bien-ban-{mid}.docx"'},
    )


@app.get("/meetings/{mid}/markdown", dependencies=[Depends(auth)])
def markdown(mid: str):
    m = _get(mid)
    if not m.get("minutes"):
        raise HTTPException(409, "Biên bản chưa sẵn sàng")
    return PlainTextResponse(export.to_markdown(m))


class EmailIn(BaseModel):
    to: list[str]
    note: str = ""


@app.post("/meetings/{mid}/email", dependencies=[Depends(auth)])
def email(mid: str, body: EmailIn):
    if not config.EMAIL_ENABLED:
        raise HTTPException(400, "Server chưa cấu hình gửi email (SMTP).")
    m = _get(mid)
    if not m.get("minutes"):
        raise HTTPException(409, "Biên bản chưa sẵn sàng")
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
