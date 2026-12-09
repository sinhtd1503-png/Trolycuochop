"""Xuất biên bản ra Word (.docx) và Markdown."""
import io
from datetime import date

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor


def _fmt_date(s: str | None) -> str:
    try:
        return date.fromisoformat((s or "")[:10]).strftime("%d/%m/%Y")
    except ValueError:
        return s or ""


def copyright_line(m: dict) -> str:
    from .config import COPYRIGHT_OWNER
    year = (m.get("meeting_date") or "")[:4] or str(date.today().year)
    return f"Copyright © {year} {COPYRIGHT_OWNER}. All rights reserved."


def _shade(cell, hex_color):
    tcPr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:fill"), hex_color)
    tcPr.append(shd)


def to_docx(m: dict) -> bytes:
    mn = m.get("minutes") or {}
    doc = Document()
    st = doc.styles["Normal"]
    st.font.name = "Times New Roman"
    st.font.size = Pt(12)

    h = doc.add_paragraph()
    h.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = h.add_run("BIÊN BẢN CUỘC HỌP")
    r.bold, r.font.size = True, Pt(18)
    t = doc.add_paragraph()
    t.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = t.add_run(mn.get("title") or m.get("title") or "")
    r.bold, r.font.size, r.font.color.rgb = True, Pt(14), RGBColor(0x1F, 0x3A, 0x5F)

    info = doc.add_table(rows=0, cols=2)
    info.style = "Table Grid"
    for k, v in [
        ("Chủ đề", mn.get("title") or m.get("title") or ""),
        ("Ngày họp", _fmt_date(m.get("meeting_date"))),
        ("Thời lượng", f"{round((m.get('duration_sec') or 0) / 60)} phút"),
        ("Thành phần tham dự", "\n".join(
            p["name"] + (f" – {p['role']}" if p.get("role") else "") for p in mn.get("participants", [])
        )),
    ]:
        row = info.add_row().cells
        row[0].text, row[1].text = k, v
        row[0].paragraphs[0].runs[0].bold = True
        _shade(row[0], "E8EEF5")

    def heading(text):
        p = doc.add_paragraph()
        p.paragraph_format.space_before = Pt(12)
        rr = p.add_run(text)
        rr.bold, rr.font.size, rr.font.color.rgb = True, Pt(13), RGBColor(0x1F, 0x3A, 0x5F)

    heading("I. TÓM TẮT")
    doc.add_paragraph(mn.get("summary", ""))

    heading("II. NỘI DUNG CHIA SẺ")
    for i, topic in enumerate(mn.get("shared_info", []), 1):
        p = doc.add_paragraph()
        p.add_run(f"{i}. {topic['topic']}").bold = True
        for c in topic.get("contributions", []):
            sp = doc.add_paragraph(style="List Bullet")
            sp.add_run(c["speaker"]).bold = True
            for pt in c.get("points", []):
                doc.add_paragraph(pt, style="List Bullet 2")

    if mn.get("decisions"):
        heading("III. CÁC QUYẾT ĐỊNH / THỐNG NHẤT")
        for d in mn["decisions"]:
            doc.add_paragraph(d, style="List Bullet")

    heading("IV. HÀNH ĐỘNG TIẾP THEO")
    tbl = doc.add_table(rows=1, cols=5)
    tbl.style = "Table Grid"
    tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    for cell, txt in zip(tbl.rows[0].cells, ["STT", "Hành động", "Mô tả", "PIC", "Deadline"]):
        cell.text = txt
        cell.paragraphs[0].runs[0].bold = True
        _shade(cell, "1F3A5F")
        cell.paragraphs[0].runs[0].font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF)
    for a in mn.get("action_items", []):
        row = tbl.add_row().cells
        for cell, txt in zip(row, [str(a.get("no", "")), a["title"], a["description"], a["pic"], a["deadline"]]):
            cell.text = txt

    if mn.get("open_issues"):
        heading("V. VẤN ĐỀ CÒN BỎ NGỎ")
        for d in mn["open_issues"]:
            doc.add_paragraph(d, style="List Bullet")

    # Chân trang mọi trang: bản quyền
    fp = doc.sections[0].footer.paragraphs[0]
    fp.alignment = WD_ALIGN_PARAGRAPH.CENTER
    fr = fp.add_run(copyright_line(m))
    fr.font.size, fr.font.color.rgb = Pt(9), RGBColor(0x6B, 0x72, 0x80)

    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def to_markdown(m: dict) -> str:
    mn = m.get("minutes") or {}
    L = ["# BIÊN BẢN CUỘC HỌP", "",
         f"**Chủ đề:** {mn.get('title') or m.get('title') or ''}  ",
         f"**Ngày họp:** {_fmt_date(m.get('meeting_date'))}  ",
         f"**Thời lượng:** {round((m.get('duration_sec') or 0) / 60)} phút  ",
         "**Thành phần tham dự:** " + ", ".join(
             p["name"] + (f" ({p['role']})" if p.get("role") else "") for p in mn.get("participants", [])),
         "", "## I. Tóm tắt", mn.get("summary", ""), "", "## II. Nội dung chia sẻ"]
    for i, t in enumerate(mn.get("shared_info", []), 1):
        L.append(f"### {i}. {t['topic']}")
        for c in t.get("contributions", []):
            L.append(f"- **{c['speaker']}**")
            L += [f"  - {p}" for p in c.get("points", [])]
    if mn.get("decisions"):
        L += ["", "## III. Các quyết định / thống nhất"] + [f"- {d}" for d in mn["decisions"]]
    L += ["", "## IV. Hành động tiếp theo", "",
          "| STT | Hành động | Mô tả | PIC | Deadline |", "|---|---|---|---|---|"]
    for a in mn.get("action_items", []):
        cells = [str(a.get("no", "")), a["title"], a["description"], a["pic"], a["deadline"]]
        L.append("| " + " | ".join(c.replace("|", "/").replace("\n", " ") for c in cells) + " |")
    if mn.get("open_issues"):
        L += ["", "## V. Vấn đề còn bỏ ngỏ"] + [f"- {d}" for d in mn["open_issues"]]
    L += ["", "---", copyright_line(m)]
    return "\n".join(L) + "\n"
