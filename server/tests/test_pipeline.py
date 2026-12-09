"""Test end-to-end với Gemini giả lập (không tốn tiền). Chạy: pytest -q"""
import json
import subprocess
import time
from types import SimpleNamespace as NS

import pytest


@pytest.fixture()
def api(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("APP_TOKEN", "t")
    monkeypatch.setenv("BUDGET_USD", "1")
    monkeypatch.setenv("CHUNK_MINUTES", "1")
    import importlib

    from app import config, db, mailer, main, pipeline
    for mod in (config, db, pipeline, mailer, main):
        importlib.reload(mod)

    minutes = {
        "title": "Họp kế hoạch Q1", "summary": "Tóm tắt.",
        "participants": [{"name": "An", "role": "PM"}, {"name": "Bình"}],
        "shared_info": [{"topic": "Tiến độ", "contributions": [{"speaker": "An", "points": ["Xong 80%"]}]}],
        "decisions": ["Chốt ra mắt 15/1"],
        "action_items": [{"title": "Viết spec", "description": "Spec API", "pic": "Bình", "deadline": "12/12/2026"}],
        "open_issues": [],
    }

    class Models:
        calls = []

        def generate_content(self, model, contents, config):
            self.calls.append((model, config))
            if config.thinking_config is not None and model == "gemini-3.5-flash-lite":
                raise RuntimeError("400 thinking_level is not supported")
            audio = 1500 if isinstance(contents, list) else 0
            usage = NS(prompt_token_count=audio + 500, candidates_token_count=1000, thoughts_token_count=0,
                       prompt_tokens_details=[NS(modality=NS(value="AUDIO"), token_count=audio)])
            text = json.dumps(minutes) if model == "gemini-3.8-flash" else "[00:01] An: Xin chào"
            return NS(text=text, usage_metadata=usage)

    fake = NS(models=Models(),
              files=NS(upload=lambda file, config: NS(name="f", state=NS(name="ACTIVE")),
                       get=lambda name: None, delete=lambda name: None))
    monkeypatch.setattr(pipeline, "client", lambda: fake)
    monkeypatch.setattr(pipeline, "_sleep", lambda s: None)
    from fastapi.testclient import TestClient
    with TestClient(main.app) as c:
        yield c, fake


def test_full_flow(api, tmp_path):
    c, fake = api
    wav = tmp_path / "in.m4a"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=150",
                    "-c:a", "aac", str(wav)], check=True)
    h = {"Authorization": "Bearer t"}
    assert c.get("/budget").status_code == 401
    r = c.post("/meetings", headers=h, files={"audio": ("rec.m4a", wav.read_bytes(), "audio/m4a")},
               data={"title": "Họp", "participants": "An, Bình", "meeting_date": "2026-12-08"})
    mid = r.json()["id"]
    for _ in range(100):
        m = c.get(f"/meetings/{mid}", headers=h).json()
        if m["status"] in ("done", "failed"):
            break
        time.sleep(0.1)
    assert m["status"] == "done", m.get("error")
    # 150s, chunk 1 phút -> 3 đoạn chép lời + 1 lần soạn biên bản
    steps = [d["step"] for d in m["cost_detail"]]
    assert steps == ["transcribe 1/3", "transcribe 2/3", "transcribe 3/3", "minutes"], steps
    assert m["minutes"]["action_items"][0]["no"] == 1
    # transcribe: 1500 audio*0.30 + 500 text*0.30 + 1000 out*2.50 = 0.0031; minutes: 500*0.75+1000*3.75
    expected = 3 * 0.0031 + 0.004125
    assert abs(m["cost_usd"] - expected) < 1e-9
    b = c.get("/budget", headers=h).json()
    assert abs(b["remaining_usd"] - (1 - expected)) < 1e-6
    assert abs(m["remaining_after_usd"] - b["remaining_usd"]) < 1e-6
    d = c.get(f"/meetings/{mid}/docx", headers=h)
    assert d.status_code == 200 and d.content[:2] == b"PK"
    md = c.get(f"/meetings/{mid}/markdown", headers=h).text
    assert "| 1 | Viết spec | Spec API | Bình | 12/12/2026 |" in md
    # xoá vẫn giữ chi phí trong ngân sách
    assert c.delete(f"/meetings/{mid}", headers=h).status_code == 200
    assert abs(c.get("/budget", headers=h).json()["spent_usd"] - expected) < 1e-6


def test_web_email_and_browser_audio(api, tmp_path, monkeypatch):
    c, fake = api
    from app import config, mailer
    h = {"Authorization": "Bearer t"}
    # Trang web phục vụ công khai, API vẫn cần mã
    assert "Trợ lý cuộc họp" in c.get("/").text
    assert c.get("/app.js").status_code == 200
    assert c.get("/meetings").status_code == 401
    # File webm từ trình duyệt (không có thời lượng trong header) vẫn đo được
    webm = tmp_path / "rec.webm"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=300:d=20",
                    "-c:a", "libopus", "-f", "webm", "-live", "1", str(webm)], check=True)
    r = c.post("/meetings", headers=h, files={"audio": ("rec.webm", webm.read_bytes(), "audio/webm")},
               data={"title": "Web"})
    mid = r.json()["id"]
    for _ in range(100):
        m = c.get(f"/meetings/{mid}", headers=h).json()
        if m["status"] in ("done", "failed"):
            break
        time.sleep(0.1)
    assert m["status"] == "done", m.get("error")
    assert 19 <= m["duration_sec"] <= 21
    # Email: chưa cấu hình -> 400; cấu hình rồi -> gửi kèm docx
    assert c.post(f"/meetings/{mid}/email", headers=h, json={"to": ["a@b.com"]}).status_code == 400
    sent = []

    class FakeSMTP:
        def __init__(self, *a, **k): pass
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def starttls(self): pass
        def login(self, u, p): pass
        def send_message(self, msg): sent.append(msg)

    monkeypatch.setattr(mailer.smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(config, "EMAIL_ENABLED", True)
    monkeypatch.setattr(config, "SMTP_HOST", "smtp.x")
    monkeypatch.setattr(config, "SMTP_FROM", "me@x.com")
    assert c.post(f"/meetings/{mid}/email", headers=h, json={"to": ["bad"]}).status_code == 400
    r = c.post(f"/meetings/{mid}/email", headers=h, json={"to": ["a@b.com", "c@d.vn"], "note": "Gửi anh chị"})
    assert r.status_code == 200, r.text
    msg = sent[0]
    assert msg["To"] == "a@b.com, c@d.vn" and "Biên bản cuộc họp" in msg["Subject"]
    att = [p for p in msg.iter_attachments()]
    assert att[0].get_filename().endswith(".docx") and att[0].get_content()[:2] == b"PK"
    assert c.get("/budget", headers=h).json()["email_enabled"] is True


def test_title_edit_copyright_and_no_money_in_exports(api, tmp_path):
    c, fake = api
    import io
    from docx import Document
    h = {"Authorization": "Bearer t"}
    wav = tmp_path / "a.m4a"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=d=5", "-c:a", "aac", str(wav)], check=True)
    mid = c.post("/meetings", headers=h, files={"audio": ("a.m4a", wav.read_bytes(), "audio/m4a")},
                 data={"title": "Cũ", "meeting_date": "2026-12-09"}).json()["id"]
    for _ in range(100):
        if c.get(f"/meetings/{mid}", headers=h).json()["status"] in ("done", "failed"):
            break
        time.sleep(0.1)
    # Sửa chủ đề: cập nhật cả danh sách lẫn biên bản
    assert c.patch(f"/meetings/{mid}", headers=h, json={"title": "  "}).status_code == 400
    assert c.patch(f"/meetings/{mid}", headers=h, json={"title": "Họp chiến lược 2027"}).status_code == 200
    m = c.get(f"/meetings/{mid}", headers=h).json()
    assert m["title"] == m["minutes"]["title"] == "Họp chiến lược 2027"
    assert m["copyright"] == "Copyright © 2026 SinhTD. All rights reserved."
    assert c.get("/meetings", headers=h).json()[0]["title"] == "Họp chiến lược 2027"
    # Biên bản xuất ra: có bản quyền, không có tiền/ngân sách
    md = c.get(f"/meetings/{mid}/markdown", headers=h).text
    assert "Họp chiến lược 2027" in md and md.rstrip().endswith("Copyright © 2026 SinhTD. All rights reserved.")
    doc = Document(io.BytesIO(c.get(f"/meetings/{mid}/docx", headers=h).content))
    body = "\n".join(p.text for p in doc.paragraphs) + "\n".join(
        cell.text for t in doc.tables for row in t.rows for cell in row.cells)
    footer = doc.sections[0].footer.paragraphs[0].text
    assert footer == "Copyright © 2026 SinhTD. All rights reserved."
    for text in (md, body):
        for word in ("$", "USD", "₫", "Chi phí", "Ngân sách", "ngân sách"):
            assert word not in text, word
    # Email: chưa có tài khoản/mật khẩu trong .env -> chưa bật
    b = c.get("/budget", headers=h).json()
    assert b["email_enabled"] is False
