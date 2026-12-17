"""One local Chatterbox reading at a time, independent of the Whisper engine."""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import uuid
import wave
from pathlib import Path

from .documents import chapter, passages
from .engine import UserError
from .events import EventBus
from .files import voice_sample

log = logging.getLogger(__name__)
PYTHON = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share")) / "scribe/chatterbox/bin/python"
WORKER = Path(__file__).with_name("narrate.py").resolve()
MAX_SAMPLE = 16 * 1024 * 1024
MAX_REQUEST = 24 * 1024 * 1024  # JSON, including a base64 voice sample
LANGUAGES = {
    "en": "English",
    "ar": "Arabic",
    "zh": "Chinese",
    "da": "Danish",
    "nl": "Dutch",
    "fi": "Finnish",
    "fr": "French",
    "de": "German",
    "el": "Greek",
    "he": "Hebrew",
    "hi": "Hindi",
    "it": "Italian",
    "ja": "Japanese",
    "ko": "Korean",
    "ms": "Malay",
    "no": "Norwegian",
    "pl": "Polish",
    "pt": "Portuguese",
    "ru": "Russian",
    "es": "Spanish",
    "sw": "Swahili",
    "sv": "Swedish",
    "tr": "Turkish",
}
# Label, minimum, maximum, initial value. Sent to the page and enforced here.
CONTROLS = {
    "exaggeration": ("Exaggeration", 0, 2, 0.5),
    "cfg_weight": ("CFG weight", 0, 1, 0.3),
    "temperature": ("Temperature", 0.05, 1.5, 0.4),
    "repetition_penalty": ("Repetition penalty", 1, 3, 1.2),
    "min_p": ("Min P", 0, 1, 0.05),
    "top_p": ("Top P", 0.01, 1, 1.0),
}


def setup_error() -> str:
    if not PYTHON.is_file():
        return "Run ./install-voice.sh in the Scribe folder once to install Chatterbox."
    if not shutil.which("ffmpeg"):
        return "Install FFmpeg to read voice samples and export audiobooks."
    return ""


def reading(body: dict) -> dict:
    language, model = body.get("language", "en"), body.get("model", "v3")
    if not isinstance(language, str) or language not in LANGUAGES or model not in ("v2", "v3"):
        raise UserError("Choose a supported language and Chatterbox model.")
    supplied = body.get("settings", {})
    if not isinstance(supplied, dict) or supplied.keys() - CONTROLS.keys():
        raise UserError("Check the voice settings.")
    settings = {}
    for key, (name, low, high, default) in CONTROLS.items():
        value = supplied.get(key, default)
        if type(value) not in (float, int) or not low <= value <= high:
            raise UserError(f"Set {name} between {low} and {high}.")
        settings[key] = float(value)
    preview = body.get("preview", False)
    if not isinstance(preview, bool):
        raise UserError("Choose preview or full reading.")
    parts = passages(chapter(body.get("text")), language)
    if preview:
        # Include some prose even if the chapter starts with a short heading.
        parts = parts[: 2 if len(parts[0][0]) < 40 else 1]
    return {"language": language, "model": model, "preview": preview, "settings": settings, "passages": parts}


def prepare_voice(sample: str, folder: Path) -> None:
    """Only retain the short mono prompt, without metadata."""
    try:
        data = base64.b64decode(sample, validate=True)
    except (TypeError, ValueError):
        raise UserError("Couldn’t read that voice sample.") from None
    if not data or len(data) > MAX_SAMPLE:
        raise UserError("Choose a voice sample up to 16 MB.")
    pcm = voice_sample(data, rate=24000)
    if len(pcm) < 2 * 24000 or pcm.std() < 0.0003:
        raise UserError("Choose a clear voice recording with at least two seconds of speech.")
    with wave.open(str(folder / "voice.wav"), "wb") as out:
        out.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        out.writeframes((pcm * 32768).astype("<i2").tobytes())


class Audiobooks:
    """Keep the latest successful preview and book until cleared or Scribe quits."""

    def __init__(self, bus: EventBus, device: str):
        self.bus = bus
        self.device = device
        self._lock = threading.RLock()
        self._process: subprocess.Popen | None = None
        self._thread: threading.Thread | None = None
        self._active: dict | None = None
        self._error = ""
        self._outputs: dict[bool, tuple[dict, Path]] = {}
        self._closed = False

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "active": self._active,
                "error": self._error,
                "outputs": [item for item, _ in self._outputs.values()],
            }

    def _publish(self):
        self.bus.publish("audiobooks", **self.snapshot())

    def start(self, body: dict) -> None:
        job = reading(body)
        if error := setup_error():
            raise UserError(error)
        title = body.get("title") or "Audiobook"
        if not isinstance(title, str) or len(title) > 120:
            raise UserError("Use a title up to 120 characters.")
        title = re.sub(r'[\x00-\x1f/\\:*?"<>|\ud800-\udfff]', "", title).strip(" .") or "Audiobook"
        sample = body.get("sample")
        if sample is not None and not isinstance(sample, str):
            raise UserError("Choose a voice recording.")
        folder = Path(tempfile.mkdtemp(prefix="scribe-book-"))
        try:
            if sample is not None:
                prepare_voice(sample, folder)
            with self._lock:
                if self._active or self._closed:
                    raise UserError("Wait for the current reading to finish or cancel it first.")
                process = subprocess.Popen(
                    [str(PYTHON), "-I", str(WORKER)],
                    cwd=folder,
                    start_new_session=True,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                )
                self._process = process
                self._error = ""
                self._active = {
                    "id": uuid.uuid4().hex,
                    "title": title,
                    "preview": job["preview"],
                    "done": -1,
                    "total": len(job["passages"]),
                }
                self._thread = threading.Thread(
                    target=self._run,
                    args=(process, folder, job),
                    name="audiobook",
                    daemon=True,
                )
                self._thread.start()
                self._publish()
        except Exception:
            shutil.rmtree(folder, ignore_errors=True)
            raise

    def _run(self, process: subprocess.Popen, folder: Path, job: dict) -> None:
        error = "Couldn’t finish this reading. Try a shorter passage or reset the voice settings."
        try:
            with process:
                assert process.stdin and process.stdout
                with process.stdin:
                    json.dump({**job, "device": self.device}, process.stdin)
                for line in process.stdout:
                    if match := re.fullmatch(r"passage (\d+)\n", line):
                        with self._lock:
                            assert self._active
                            self._active = {**self._active, "done": int(match[1])}
                            self._publish()
                    elif line.startswith("failure "):
                        reason = line.split()[1]
                        log.warning("Chatterbox failed (%s)", reason)
                        if reason == "OutOfMemoryError":
                            error = "Not enough GPU memory. Close other GPU applications and try again."
                        elif reason in (
                            "ModuleNotFoundError",
                            "ImportError",
                            "FileNotFoundError",
                            "LocalEntryNotFoundError",
                        ):
                            error = "Chatterbox is missing files. Run ./install-voice.sh again."
                        elif reason == "CalledProcessError":
                            error = "FFmpeg couldn’t export the audio. Check disk space and the MP3 and AAC encoders."
        except OSError:
            log.warning("Lost contact with the Chatterbox worker.")
        with self._lock:
            assert self._active
            if self._process is not None and process.returncode == 0:
                preview = job["preview"]
                if old := self._outputs.get(preview):
                    shutil.rmtree(old[1], ignore_errors=True)
                self._outputs[preview] = self._active, folder
            else:
                shutil.rmtree(folder, ignore_errors=True)
                self._error = error if self._process else ""
            self._process = self._active = None
            self._publish()

    def audio(self, id: str, fmt: str) -> tuple[Path, str]:
        with self._lock:
            for item, folder in self._outputs.values():
                if item["id"] == id and fmt in ("mp3", "m4a", "wav"):
                    path = folder / f"book.{fmt}"
                    if path.is_file():
                        return path, f"{item['title']}.{fmt}"
        raise UserError("That audio is no longer available.")

    def cancel(self, id: str) -> None:
        with self._lock:
            if self._process and self._active and self._active["id"] == id:
                try:
                    os.killpg(self._process.pid, signal.SIGKILL)  # include an in-progress FFmpeg export
                except ProcessLookupError:
                    pass
                self._process = None

    def clear(self) -> None:
        with self._lock:
            if self._active:
                raise UserError("Cancel the reading before clearing it.")
            for _, folder in self._outputs.values():
                shutil.rmtree(folder, ignore_errors=True)
            self._outputs.clear()
            self._error = ""
            self._publish()

    def shutdown(self) -> None:
        with self._lock:
            self._closed = True
            if self._active:
                self.cancel(self._active["id"])
        if self._thread:
            self._thread.join()
        self.clear()
