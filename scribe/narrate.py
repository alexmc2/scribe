"""Chatterbox worker. Run by audiobooks.py with its own Python, in a private directory."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

# The multilingual v3 checkpoint and the companion files it was released with.
REVISION = "ef85ce7bef2f3f1a74d0d837d379d2fcb68203cd"
FILES = ("ve.pt", "s3gen.pt", "conds.pt", "grapheme_mtl_merged_expanded_v1.json", "Cangjie5_TC.json")
T3 = "t3_mtl23ls_{}.safetensors"
PREVIEW_SECONDS = 30


def weights(download=False) -> Path:
    from huggingface_hub import hf_hub_download

    for name in (*FILES, T3.format("v2"), T3.format("v3")):
        path = hf_hub_download("ResembleAI/chatterbox", name, revision=REVISION, local_files_only=not download)
    return Path(path).parent


class NaturalEnd:
    """Let the model emit its own end token, as in the long-form CLI.

    Chatterbox 0.1.7's optional alignment heuristic stops even mid-sentence
    on two identical speech tokens and adds new attention hooks per call.
    Replace just that heuristic in this isolated, version-pinned process.
    """

    def __init__(self, *args, eos_idx, **kwargs):
        self.eos_idx = eos_idx

    def step(self, logits, **kwargs):
        return logits


def load_model(version: str, device: str):
    from chatterbox.models.t3 import t3  # ty: ignore[import-not-found]
    from chatterbox.mtl_tts import ChatterboxMultilingualTTS  # ty: ignore[import-not-found]

    t3.AlignmentStreamAnalyzer = NaturalEnd
    # 0.1.7 expects the v2 filename even for compatible v3 weights. Give the
    # loader its own view of the snapshot, without changing the shared cache.
    source = weights()
    with tempfile.TemporaryDirectory(dir=".") as folder:
        for name in FILES:
            (Path(folder) / name).symlink_to(source / name)
        (Path(folder) / T3.format("v2")).symlink_to(source / T3.format(version))
        # The Chinese tokenizer treats its own directory as a Hub cache.
        cache = Path(folder) / "models--ResembleAI--chatterbox"
        (cache / "refs").mkdir(parents=True)
        (cache / "refs/main").write_text(REVISION)
        (cache / "snapshots").mkdir()
        (cache / "snapshots" / REVISION).symlink_to(source)
        return ChatterboxMultilingualTTS.from_local(folder, device)


def write_reading(model, job: dict, out: wave.Wave_write) -> None:
    import numpy as np

    # Use actual audio time: the opening can be several short headings.
    # Stop at a passage boundary so the preview never cuts a word in half.
    out.setparams((1, 2, model.sr, 0, "NONE", "not compressed"))
    out.writeframesraw(b"\0\0" * round(model.sr * 0.15))
    for i, (text, pause) in enumerate(job["passages"], 1):
        audio = model.generate(text, language_id=job["language"], **job["settings"]).numpy().reshape(-1)
        # The final speech token can decode as a burst of noise. Leave
        # breaths intact but avoid stacking dead air on the planned pause.
        audio = audio[: -round(model.sr * 0.04)]
        voiced = np.flatnonzero(np.abs(audio) > 0.002)
        if not len(voiced) or not np.isfinite(audio).all():
            raise ValueError("Invalid audio")
        margin = model.sr // 10
        audio = audio[max(0, voiced[0] - margin) : voiced[-1] + margin]
        fade = np.linspace(0, 1, min(len(audio) // 2, model.sr // 100))
        if len(fade):
            audio[: len(fade)] *= fade
            audio[-len(fade) :] *= fade[::-1]
        out.writeframesraw((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
        print(f"passage {i}", flush=True)
        if job["preview"] and out.getnframes() >= PREVIEW_SECONDS * model.sr:
            break
        out.writeframesraw(b"\0\0" * round(model.sr * pause))
    out.writeframesraw(b"\0\0" * round(model.sr * 0.25))


def render(job: dict) -> None:
    import torch  # ty: ignore[import-not-found]

    device = job["device"]
    if device == "auto":
        device = "cuda" if torch.cuda.is_available() else "cpu"
    model = load_model(job["model"], device)
    settings = job["settings"]
    voice = Path("voice.wav")
    if voice.exists():
        model.prepare_conditionals(str(voice), exaggeration=settings["exaggeration"])
        voice.unlink()

    # Keep just one passage in memory. A brief fade prevents clicks at joins.
    print("passage 0", flush=True)
    with wave.open("book.wav", "wb") as out:
        write_reading(model, job, out)

    if not job["preview"]:
        subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-loglevel",
                "error",
                "-i",
                "book.wav",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "96k",
                "book.mp3",
                "-c:a",
                "aac",
                "-b:a",
                "96k",
                "-movflags",
                "+faststart",
                "book.m4a",
            ],
            check=True,
        )


if __name__ == "__main__":
    if sys.argv[1:] == ["--download"]:
        weights(download=True)
    else:
        os.environ["HF_HUB_OFFLINE"] = "1"
        try:
            render(json.load(sys.stdin))
        except (RuntimeError, ValueError, OSError, ImportError, subprocess.SubprocessError) as exc:
            # Report the category, never the text, voice or private paths.
            print(f"failure {type(exc).__name__}", flush=True)
            sys.exit(1)
