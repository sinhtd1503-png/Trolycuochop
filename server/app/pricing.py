"""Tính chi phí thực tế từ usage_metadata mà Gemini trả về."""
from .config import price_for


def usage_cost(model: str, usage) -> dict:
    if usage is None:
        return {"model": model, "audio_tokens": 0, "text_tokens": 0, "output_tokens": 0, "usd": 0.0}
    prompt = usage.prompt_token_count or 0
    audio = sum(
        (d.token_count or 0)
        for d in (usage.prompt_tokens_details or [])
        if str(getattr(d.modality, "value", d.modality)).upper() == "AUDIO"
    )
    text = max(prompt - audio, 0)
    # Token "thinking" được tính tiền như output
    out = (usage.candidates_token_count or 0) + (usage.thoughts_token_count or 0)
    p = price_for(model)
    usd = (audio * p["in_audio"] + text * p["in_text"] + out * p["out"]) / 1_000_000
    return {"model": model, "audio_tokens": audio, "text_tokens": text, "output_tokens": out, "usd": usd}
