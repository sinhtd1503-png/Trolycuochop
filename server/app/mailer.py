"""Gửi biên bản qua email (SMTP), kèm file Word."""
import re
import smtplib
from email.message import EmailMessage
from email.utils import formataddr

from . import config, export

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def send_minutes(m: dict, to: list[str], note: str = "") -> None:
    mn = m.get("minutes") or {}
    title = mn.get("title") or m.get("title") or "Cuộc họp"
    msg = EmailMessage()
    msg["Subject"] = f"Biên bản cuộc họp: {title} ({export._fmt_date(m.get('meeting_date'))})"
    msg["From"] = formataddr((config.SMTP_FROM_NAME, config.SMTP_FROM))
    msg["Reply-To"] = config.SMTP_FROM
    msg["To"] = ", ".join(to)
    body = (note.strip() + "\n\n" if note.strip() else "") + export.to_markdown(m)
    msg.set_content(body)
    msg.add_attachment(
        export.to_docx(m),
        maintype="application",
        subtype="vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename=f"bien-ban-{m['id']}.docx",
    )
    if config.SMTP_PORT == 465:
        conn = smtplib.SMTP_SSL(config.SMTP_HOST, config.SMTP_PORT, timeout=30)
    else:
        conn = smtplib.SMTP(config.SMTP_HOST, config.SMTP_PORT, timeout=30)
    with conn as s:
        if config.SMTP_PORT != 465:
            s.starttls()
        if config.SMTP_USER:
            s.login(config.SMTP_USER, config.SMTP_PASSWORD)
        s.send_message(msg)
