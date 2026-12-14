"""Offline speech worker. A process owns one reply and only writes a mono WAV."""
import hashlib
import json
import re
import sys
import wave
from pathlib import Path


def phrases(text, limit=320):
    # The model has a token limit. Never feed a whole long reply in one call.
    for line in text.splitlines():
        rest = line.strip()
        while len(rest) > limit:
            stops = list(re.finditer(r"(?<=[.!?…;])\s+", rest[:limit]))
            cut = stops[-1].start() if stops else rest.rfind(" ", 0, limit)
            if cut < 1:
                cut = limit
            yield rest[:cut]
            rest = rest[cut:].lstrip()
        if rest:
            yield rest


def render(voice, text, output):
    import torch
    if voice != "aidar":
        raise ValueError("Invalid voice")
    torch.set_num_threads(4)
    spec = json.loads(Path(__file__).with_name("tts-lock.json").read_text(encoding="utf-8"))
    path = Path(sys.executable).parent / spec["model"]["file"]
    # A torch package contains executable code. Check the exact asset before loading.
    with path.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != spec["model"]["sha256"]:
            raise ValueError("Unexpected model")
        source.seek(0)
        model = torch.package.PackageImporter(source).load_pickle("tts_models", "model")
        model.to(torch.device("cpu"))
        rate = 24000
        with torch.inference_mode(), wave.open(str(output), "wb") as audio:
            audio.setparams((1, 2, rate, 0, "NONE", ""))
            for chunk in phrases(text):
                if not re.search("[а-яё]", chunk, re.I):
                    continue
                samples = model.apply_tts(text=chunk, speaker=voice, sample_rate=rate, put_accent=True, put_yo=True)
                if audio.tell():
                    audio.writeframesraw(bytes(rate // 3))
                audio.writeframesraw((samples.clamp(-1, 1) * 32767).to(torch.int16).cpu().numpy().tobytes())
                if audio.tell() > rate * 1200:
                    raise ValueError("Audio too long")
            if not audio.tell():
                raise ValueError("No speech")


if __name__ == "__main__":
    text = "Проверка звука." if sys.argv[1] == "--test" else sys.stdin.buffer.read().decode("utf-8")
    render("aidar" if sys.argv[1] == "--test" else sys.argv[1], text, sys.argv[2])
