"""Rà soát biên bản: kiểm tra dữ liệu người dùng sửa, chuẩn hoá trước khi phê duyệt."""
from pydantic import BaseModel, Field


class Participant(BaseModel):
    name: str = Field("", max_length=200)
    role: str = Field("", max_length=200)


class Contribution(BaseModel):
    speaker: str = Field("", max_length=200)
    points: list[str] = Field(default_factory=list, max_length=200)


class Topic(BaseModel):
    topic: str = Field("", max_length=500)
    contributions: list[Contribution] = Field(default_factory=list, max_length=100)


class ActionItem(BaseModel):
    title: str = Field("", max_length=500)
    description: str = Field("", max_length=5000)
    pic: str = Field("", max_length=300)
    deadline: str = Field("", max_length=100)


class Minutes(BaseModel):
    title: str = Field("", max_length=300)
    summary: str = Field("", max_length=20000)
    participants: list[Participant] = Field(default_factory=list, max_length=200)
    shared_info: list[Topic] = Field(default_factory=list, max_length=200)
    decisions: list[str] = Field(default_factory=list, max_length=200)
    action_items: list[ActionItem] = Field(default_factory=list, max_length=300)
    open_issues: list[str] = Field(default_factory=list, max_length=200)


def to_dict(mn: Minutes) -> dict:
    d = mn.model_dump()
    for i, a in enumerate(d["action_items"], 1):
        a["no"] = i
    return d


def clean(mn: Minutes) -> dict:
    """Bỏ dòng trống, khoảng trắng thừa — dùng khi phê duyệt."""
    st = lambda x: " ".join(x.split()) if "\n" not in x else x.strip()  # noqa: E731
    lines = lambda xs: [st(x) for x in xs if x.strip()]  # noqa: E731
    d = {
        "title": st(mn.title),
        "summary": mn.summary.strip(),
        "participants": [{"name": st(p.name), "role": st(p.role)} for p in mn.participants if p.name.strip()],
        "shared_info": [],
        "decisions": lines(mn.decisions),
        "action_items": [],
        "open_issues": lines(mn.open_issues),
    }
    for t in mn.shared_info:
        contribs = [{"speaker": st(c.speaker) or "Chưa rõ", "points": lines(c.points)}
                    for c in t.contributions if c.speaker.strip() or any(p.strip() for p in c.points)]
        if t.topic.strip() or contribs:
            d["shared_info"].append({"topic": st(t.topic) or "Nội dung khác", "contributions": contribs})
    for a in mn.action_items:
        if a.title.strip() or a.description.strip():
            d["action_items"].append({"no": len(d["action_items"]) + 1, "title": st(a.title) or st(a.description)[:80],
                                      "description": a.description.strip(), "pic": st(a.pic) or "Chưa xác định",
                                      "deadline": st(a.deadline) or "Chưa xác định"})
    return d
