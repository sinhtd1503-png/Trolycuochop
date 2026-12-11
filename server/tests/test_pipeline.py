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
        if m["status"] in ("done", "failed", "review"):
            break
        time.sleep(0.1)
    assert m["status"] == "review", m.get("error")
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
    assert c.get(f"/meetings/{mid}/docx", headers=h).status_code == 409  # chưa duyệt -> không chia sẻ
    assert c.post(f"/meetings/{mid}/approve", headers=h).status_code == 200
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
        if m["status"] in ("done", "failed", "review"):
            break
        time.sleep(0.1)
    assert m["status"] == "review", m.get("error")
    assert 19 <= m["duration_sec"] <= 21
    assert c.post(f"/meetings/{mid}/approve", headers=h).status_code == 200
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
        if c.get(f"/meetings/{mid}", headers=h).json()["status"] in ("done", "failed", "review"):
            break
        time.sleep(0.1)
    # Sửa chủ đề: cập nhật cả danh sách lẫn biên bản
    assert c.patch(f"/meetings/{mid}", headers=h, json={"title": "  "}).status_code == 400
    assert c.patch(f"/meetings/{mid}", headers=h, json={"title": "Họp chiến lược 2027"}).status_code == 200
    m = c.get(f"/meetings/{mid}", headers=h).json()
    assert m["title"] == m["minutes"]["title"] == "Họp chiến lược 2027"
    assert m["copyright"] == "Copyright © 2026 SinhTD. All rights reserved."
    assert c.get("/meetings", headers=h).json()[0]["title"] == "Họp chiến lược 2027"
    assert c.post(f"/meetings/{mid}/approve", headers=h).status_code == 200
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


# ------------------------------------------------------------ lỗi Gemini 503: retry, fallback, làm tiếp
def _wait(c, h, mid, statuses=("done", "failed", "review")):
    for _ in range(200):
        m = c.get(f"/meetings/{mid}", headers=h).json()
        if m["status"] in statuses:
            return m
        time.sleep(0.05)
    return m


def _tone(tmp_path, name, sec, codec="aac"):
    p = tmp_path / name
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", f"sine=f=440:d={sec}",
                    "-c:a", codec, str(p)], check=True)
    return p


def _overloaded():
    from google.genai import errors
    return errors.ServerError(503, {"error": {"code": 503, "message": "overloaded", "status": "UNAVAILABLE"}})


def test_503_retry_then_success_keeps_done_chunks(api, tmp_path, monkeypatch):
    c, fake = api
    from app import pipeline
    h = {"Authorization": "Bearer t"}
    sleeps = []
    monkeypatch.setattr(pipeline, "_sleep", lambda s: sleeps.append(s))
    orig = fake.models.generate_content
    state = {"fails": 3}

    def flaky(model, contents, config):
        # đoạn 2/2 bị 503 ba lần rồi mới thành công
        if isinstance(contents, list) and "đoạn 2/2" in contents[1] and state["fails"]:
            state["fails"] -= 1
            raise _overloaded()
        return orig(model, contents, config)

    monkeypatch.setattr(fake.models, "generate_content", flaky)
    wav = _tone(tmp_path, "a.m4a", 90)  # chunk 1 phút -> 2 đoạn
    mid = c.post("/meetings", headers=h, files={"audio": ("a.m4a", wav.read_bytes(), "audio/m4a")}).json()["id"]
    m = _wait(c, h, mid)
    assert m["status"] == "review", m["error"]
    waits = [s for s in sleeps if s >= 5]
    assert len(waits) == 3 and 9 <= waits[0] <= 11 and 18 <= waits[1] <= 22 and 36 <= waits[2] <= 44
    steps = [d["step"] for d in m["cost_detail"]]
    assert steps == ["transcribe 1/2", "transcribe 2/2", "minutes"], steps  # đoạn 1 không làm lại
    assert not (pipeline.work_dir(mid)).exists()  # thành công -> xoá file tạm


def test_fallback_then_resume_only_failed_chunk(api, tmp_path, monkeypatch):
    c, fake = api
    from app import config, pipeline
    h = {"Authorization": "Bearer t"}
    monkeypatch.setattr(pipeline, "_sleep", lambda s: None)
    orig = fake.models.generate_content
    calls = []
    mode = {"down": True}

    def outage(model, contents, config):
        calls.append((model, contents[1] if isinstance(contents, list) else "minutes"))
        if mode["down"] and isinstance(contents, list) and "đoạn 2/2" in contents[1]:
            raise _overloaded()  # cả model chính lẫn dự phòng đều sập ở đoạn 2
        return orig(model, contents, config)

    monkeypatch.setattr(fake.models, "generate_content", outage)
    wav = _tone(tmp_path, "a.m4a", 90)
    mid = c.post("/meetings", headers=h, files={"audio": ("a.m4a", wav.read_bytes(), "audio/m4a")}).json()["id"]
    m = _wait(c, h, mid)
    assert m["status"] == "failed" and "Đã lưu 1/2 đoạn" in m["error"]
    chunk2 = [x for x in calls if "đoạn 2/2" in x[1]]
    models = [x[0] for x in chunk2]
    assert models == [config.TRANSCRIBE_MODEL] * 7 + [config.TRANSCRIBE_FALLBACK_MODEL] * 7, models
    # file audio gốc vẫn còn để chạy lại
    from app import db
    assert all(__import__("pathlib").Path(s["path"]).exists() for s in db.get_meeting(mid)["segments"])

    # Gemini hồi phục -> Thử lại: chỉ chép lời đoạn 2
    mode["down"] = False
    calls.clear()
    assert c.post(f"/meetings/{mid}/retry", headers=h).status_code == 200
    m = _wait(c, h, mid)
    assert m["status"] == "review", m["error"]
    assert [x for x in calls if "đoạn 1/2" in x[1]] == []
    # 2 lần gọi = 1 lần thật + 1 lần gọi lại không kèm thinking (model giả lập không hỗ trợ thinking)
    assert len([x for x in calls if "đoạn 2/2" in x[1]]) == 2


def test_minutes_fallback_model(api, tmp_path, monkeypatch):
    c, fake = api
    from app import config as cfg, pipeline
    h = {"Authorization": "Bearer t"}
    monkeypatch.setattr(pipeline, "_sleep", lambda s: None)
    orig = fake.models.generate_content

    def minutes_down(model, contents, config):  # noqa: F811 — tên tham số phải là "config"
        if model == cfg.MINUTES_MODEL:
            raise _overloaded()
        if model == cfg.MINUTES_FALLBACK_MODEL and not isinstance(contents, list):
            return orig("gemini-3.8-flash", contents, config)  # trả JSON biên bản
        return orig(model, contents, config)

    monkeypatch.setattr(fake.models, "generate_content", minutes_down)
    wav = _tone(tmp_path, "a.m4a", 5)
    mid = c.post("/meetings", headers=h, files={"audio": ("a.m4a", wav.read_bytes(), "audio/m4a")}).json()["id"]
    m = _wait(c, h, mid)
    assert m["status"] == "review", m["error"]
    assert m["cost_detail"][-1]["model"] == cfg.MINUTES_FALLBACK_MODEL


def test_non_transient_error_fails_fast(api, tmp_path, monkeypatch):
    c, fake = api
    from google.genai import errors
    from app import pipeline
    h = {"Authorization": "Bearer t"}
    sleeps = []
    monkeypatch.setattr(pipeline, "_sleep", lambda s: sleeps.append(s))

    def bad_key(model, contents, config):
        raise errors.ClientError(400, {"error": {"code": 400, "message": "API key not valid", "status": "INVALID_ARGUMENT"}})

    monkeypatch.setattr(fake.models, "generate_content", bad_key)
    wav = _tone(tmp_path, "a.m4a", 5)
    mid = c.post("/meetings", headers=h, files={"audio": ("a.m4a", wav.read_bytes(), "audio/m4a")}).json()["id"]
    m = _wait(c, h, mid)
    assert m["status"] == "failed" and "API key not valid" in m["error"] and sleeps == []


# ------------------------------------------------------------ ghi âm trực tiếp: tải từng đoạn, đánh dấu đoạn mất
def test_live_session_segments_and_gap(api, tmp_path):
    c, fake = api
    h = {"Authorization": "Bearer t"}
    mid = c.post("/sessions", headers=h, json={"title": "Họp iPad", "participants": "Minh, Lan"}).json()["id"]
    assert c.get(f"/meetings/{mid}", headers=h).json()["status"] == "recording"
    s1 = _tone(tmp_path, "s1.webm", 30, "libopus")
    s2 = _tone(tmp_path, "s2.webm", 20, "libopus")
    s3 = _tone(tmp_path, "s3.m4a", 25)
    put = lambda seq, f, gap: c.put(f"/sessions/{mid}/segments/{seq}", headers=h,
                                    files={"audio": (f.name, f.read_bytes(), "audio/webm")},
                                    data={"gap_before_sec": str(gap)})
    assert put(1, s1, 0).status_code == 200
    assert put(2, s2, 0).status_code == 200
    # máy gửi 3 đoạn nhưng server mới có 2 -> báo thiếu
    r = c.post(f"/sessions/{mid}/finish", headers=h, json={"seqs": [1, 2, 3]})
    assert r.status_code == 409 and r.json()["detail"]["missing"] == [3]
    assert put(3, s3, 95).status_code == 200  # chuyển app 95 giây rồi ghi tiếp
    assert put(3, s3, 95).status_code == 200  # gửi lại cùng đoạn: không bị trùng
    assert c.post(f"/sessions/{mid}/finish", headers=h, json={"seqs": [1, 2, 3]}).status_code == 200
    m = _wait(c, h, mid)
    assert m["status"] == "review", m["error"]
    assert m["segments_uploaded"] == 3
    assert m["gaps"] == [{"at": 50.0, "sec": 95.0}]
    assert "[00:50] ⚠ [MẤT GHI ÂM khoảng 01:35 (từ 00:50 đến 02:25)" in m["transcript"]
    assert 169 <= m["duration_sec"] <= 171  # 30 + 20 + 95 (mất) + 25
    assert c.put(f"/sessions/{mid}/segments/4", headers=h, files={"audio": ("x.webm", b"x", "audio/webm")}).status_code == 409
    assert c.delete(f"/meetings/{mid}", headers=h).status_code == 200


# ------------------------------------------------------------ rà soát & phê duyệt
def test_review_edit_approve_reopen(api, tmp_path):
    c, fake = api
    h = {"Authorization": "Bearer t"}
    wav = _tone(tmp_path, "a.m4a", 5)
    mid = c.post("/meetings", headers=h, files={"audio": ("a.m4a", wav.read_bytes(), "audio/m4a")},
                 data={"title": "Họp", "meeting_date": "2026-12-11"}).json()["id"]
    m = _wait(c, h, mid)
    assert m["status"] == "review" and m["approved_at"] is None
    assert m["minutes_ai"] == m["minutes"]  # bản gốc AI được giữ để khôi phục
    assert c.get("/meetings", headers=h).json()[0]["status"] == "review"
    # chưa duyệt: không xuất / gửi được
    for path in ("docx", "markdown"):
        r = c.get(f"/meetings/{mid}/{path}", headers=h)
        assert r.status_code == 409 and "phê duyệt" in r.json()["detail"]

    # sửa lỗi nhỏ, tự lưu nháp (cho phép dòng trống khi đang gõ)
    draft = dict(m["minutes"])
    draft["title"] = "Họp kế hoạch Q1 (đã sửa)"
    draft["participants"] = [{"name": "Minh", "role": "Trưởng phòng"}, {"name": "  ", "role": ""}]
    draft["action_items"] = [
        {"title": "Báo cáo doanh thu", "description": "Gửi số liệu Q1", "pic": "Lan", "deadline": "15/12/2026"},
        {"title": "", "description": "", "pic": "", "deadline": ""},
        {"title": "Chuẩn bị slide", "description": "", "pic": "", "deadline": ""},
    ]
    draft["decisions"] = ["Chốt ngân sách marketing", ""]
    assert c.put(f"/meetings/{mid}/minutes", headers=h, json={"minutes": draft}).status_code == 200
    m = c.get(f"/meetings/{mid}", headers=h).json()
    assert m["status"] == "review" and m["title"] == "Họp kế hoạch Q1 (đã sửa)"
    assert [a["no"] for a in m["minutes"]["action_items"]] == [1, 2, 3]
    assert m["minutes_ai"]["title"] != m["minutes"]["title"]
    # dữ liệu sai kiểu bị từ chối
    assert c.put(f"/meetings/{mid}/minutes", headers=h, json={"minutes": {"title": 5, "action_items": "x"}}).status_code == 422

    # phê duyệt: chuẩn hoá (bỏ dòng trống, đánh số lại, điền "Chưa xác định")
    r = c.post(f"/meetings/{mid}/approve", headers=h, json={"minutes": draft})
    assert r.status_code == 200
    m = c.get(f"/meetings/{mid}", headers=h).json()
    assert m["status"] == "done" and m["approved_at"]
    mn = m["minutes"]
    assert [p["name"] for p in mn["participants"]] == ["Minh"]
    assert [(a["no"], a["title"], a["pic"], a["deadline"]) for a in mn["action_items"]] == [
        (1, "Báo cáo doanh thu", "Lan", "15/12/2026"), (2, "Chuẩn bị slide", "Chưa xác định", "Chưa xác định")]
    assert mn["decisions"] == ["Chốt ngân sách marketing"]
    md = c.get(f"/meetings/{mid}/markdown", headers=h).text
    assert "Họp kế hoạch Q1 (đã sửa)" in md and "| 2 | Chuẩn bị slide |" in md
    # đã duyệt thì không sửa nháp trực tiếp được; mở lại -> chờ duyệt, hết chia sẻ
    assert c.put(f"/meetings/{mid}/minutes", headers=h, json={"minutes": draft}).status_code == 409
    assert c.post(f"/meetings/{mid}/reopen", headers=h).status_code == 200
    m = c.get(f"/meetings/{mid}", headers=h).json()
    assert m["status"] == "review" and m["approved_at"] is None
    assert c.get(f"/meetings/{mid}/docx", headers=h).status_code == 409
    # chủ đề trống không phê duyệt được
    bad = dict(mn, title="   ")
    assert c.post(f"/meetings/{mid}/approve", headers=h, json={"minutes": bad}).status_code == 400
    # phê duyệt lại không cần gửi nội dung (dùng bản nháp đang lưu)
    assert c.post(f"/meetings/{mid}/approve", headers=h).status_code == 200
    assert c.get(f"/meetings/{mid}", headers=h).json()["status"] == "done"
