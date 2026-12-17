"""Transcribing recording files: a meeting recorded on a phone, an interview, a lecture.

A file added in the window (or named on the command line) is copied into
<folder>/.scribe/uploads, then transcribed on a background thread, one file at
a time, by the same model as live meetings. Its transcript is a meeting like
any other: listed, searchable, editable and saved as text. Paragraphs appear as
they're worked out, and the transcript is saved as it goes, so if Scribe stops
part way it carries on from there the next time it starts. The copy is removed
once the transcript is finished.

A file added in the window first waits for the user to choose the part to
transcribe (leaving out the silence before a lesson starts, say), helped by an
overview of how loud it is throughout and by playing it.

Recordings are decoded five minutes at a time, so memory use stays the same
however long they are.
"""

from __future__ import annotations

import gc
import io
import logging
import os
import re
import shutil
import tempfile
import threading
import time
from collections.abc import Generator, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

import av
import numpy as np

from .engine import ERROR, LOADING, RECORDING, Engine, UserError
from .segmenter import CONTEXT_CHARS, context_prompt
from .sessions import PARAGRAPH_GAP_S, Block, Session, Source, format_offset, now_local
from .tidy import names_in, tidy_speech
from .transcriber import SAMPLE_RATE

log = logging.getLogger(__name__)

PIECE_S = 300  # how much audio Whisper is given at a time
CUT_SEARCH_S = 20  # each piece ends at the quietest moment in its last this-many seconds
MAX_FILE_BYTES = 16 * 1024**3
SPARE_DISK_BYTES = 512 * 1024**2  # left free after taking in a file

QUEUED, WAITING, TRANSCRIBING, FAILED = "queued", "waiting", "transcribing", "failed"
READY_TO_START = "ready"  # waiting for the user to choose the part to transcribe

LEVEL_STEP_S = 0.1  # the overview's loudness is measured over this long
LEVEL_BUCKETS = 2000  # and handed over as at most this many values
LEVEL_FLOOR_DBFS = -60.0  # shown as silence


class Readable(Protocol):
    """Where a recording's bytes come from: an open file, or a request being received."""

    def read(self, size: int, /) -> bytes: ...


# Reading recordings -------------------------------------------------------------


def probe(path: Path, name: str) -> float | None:
    """How many seconds long a recording is (None if it doesn't say).

    Raises UserError if it isn't something with sound Scribe can read. Video
    files are fine: their sound is used.
    """
    try:
        with av.open(str(path), metadata_errors="ignore") as container:
            if not container.streams.audio:
                raise UserError(f"“{name}” has no sound to transcribe.")
            stream = container.streams.audio[0]
            if stream.duration and stream.time_base:
                return float(stream.duration * stream.time_base)
            if container.duration:
                return container.duration / av.time_base
            return None
    except av.FFmpegError as exc:
        raise UserError(f"“{name}” isn't a recording Scribe can read.") from exc


def _readable(frames: Iterator[av.AudioFrame]) -> Iterator[av.AudioFrame]:
    """Skip the odd damaged frame rather than giving up on the whole file."""
    while True:
        try:
            yield next(frames)
        except StopIteration:
            return
        except av.InvalidDataError:
            continue


def decode(path: Path | io.BytesIO, start: float = 0.0, *, rate: int = SAMPLE_RATE) -> Generator[np.ndarray]:
    """A recording's sound as mono float32, in blocks, from ``start`` seconds in."""
    skip = round(start * rate)
    resampler = av.AudioResampler(format="s16", layout="mono", rate=rate)
    # In-memory samples are seekable (needed by M4A) and cannot reference external files or URLs.
    source = str(path) if isinstance(path, Path) else path
    options = {} if isinstance(path, Path) else {"protocol_whitelist": "pipe"}
    try:
        with av.open(source, metadata_errors="ignore", options=options) as container:
            stream = container.streams.audio[0]
            for frame in _then_flush(_readable(iter(container.decode(stream)))):
                if frame is not None:
                    frame.pts = None  # gaps in the timestamps don't matter here
                for out in resampler.resample(frame):
                    block = out.to_ndarray().reshape(-1)
                    if skip >= len(block):
                        skip -= len(block)
                        continue
                    block, skip = block[skip:], 0
                    yield block.astype(np.float32) / 32768.0
    finally:
        # PyAV's resampler keeps memory until the garbage collector runs
        # (faster-whisper issue 390), which matters for hours of audio.
        del resampler
        gc.collect()


def _until(blocks: Iterator[np.ndarray], samples: int) -> Iterator[np.ndarray]:
    """The first ``samples`` of decoded sound, closing the decoder after."""
    try:
        for block in blocks:
            if samples <= 0:
                return
            yield block[:samples]
            samples -= len(block)
    finally:
        close = getattr(blocks, "close", None)
        if close is not None:
            close()


def voice_sample(data: bytes, rate: int) -> np.ndarray:
    """Chatterbox's speech prompt ends at six seconds. End in a pause
    instead of mid-word, or it can finish that word before reading the text.
    """
    try:
        blocks = _until(decode(io.BytesIO(data), rate=rate), 6 * rate)
        audio = np.concatenate(list(blocks))
    except (av.FFmpegError, IndexError, ValueError):
        raise UserError("Couldn’t decode that sample. Try WAV, MP3 or M4A.") from None
    if len(audio) == 6 * rate:
        audio = audio[:_quietest(audio, 4 * rate, 6 * rate, rate)]
    return audio


def levels(path: Path, cancelled: threading.Event | None = None) -> tuple[list[float], float]:
    """How loud a recording is throughout, for drawing it: values from 0
    (silence) to 1 (as loud as it gets), and how many seconds it lasts.

    Each value is the loudest tenth of a second in its stretch, so speech
    stands out from the quiet between it even across hours.
    """
    step = round(LEVEL_STEP_S * SAMPLE_RATE)
    powers: list[np.ndarray] = []
    carry = np.zeros(0, dtype=np.float32)
    total = 0
    blocks = decode(path)
    try:
        for block in blocks:
            if cancelled is not None and cancelled.is_set():
                return [], 0.0
            total += len(block)
            carry = np.concatenate([carry, block])
            whole = len(carry) // step * step
            if whole:
                powers.append(np.square(carry[:whole], dtype=np.float64).reshape(-1, step).mean(axis=1))
                carry = carry[whole:]
    finally:
        blocks.close()
    if len(carry):
        powers.append(np.array([np.square(carry, dtype=np.float64).mean()]))
    if not powers:
        return [], 0.0
    power = np.concatenate(powers)
    buckets = min(LEVEL_BUCKETS, len(power))
    edges = np.linspace(0, len(power), buckets + 1).astype(int)
    loudest = np.maximum.reduceat(power, edges[:-1])
    db = 10 * np.log10(loudest + 1e-12)
    scaled = np.clip((db - LEVEL_FLOOR_DBFS) / -LEVEL_FLOOR_DBFS, 0.0, 1.0)
    return [round(float(v), 3) for v in scaled], total / SAMPLE_RATE


def _then_flush(frames: Iterator[av.AudioFrame]) -> Iterator[av.AudioFrame | None]:
    """The frames, then None, which tells the resampler to hand over what it holds."""
    yield from frames
    yield None


def _quietest(audio: np.ndarray, low: int, high: int, rate: int = SAMPLE_RATE) -> int:
    """The middle of the quietest half second between two sample positions."""
    frame = rate // 10
    span = audio[low:high]
    count = len(span) // frame
    if count < 5:
        return high
    energy = (span[: count * frame].reshape(count, frame) ** 2).mean(axis=1)
    smooth = np.convolve(energy, np.ones(5) / 5, mode="valid")
    return low + (int(np.argmin(smooth)) + 2) * frame + frame // 2


def pieces(
    blocks: Iterator[np.ndarray], piece_s: float = PIECE_S, search_s: float = CUT_SEARCH_S
) -> Iterator[tuple[int, np.ndarray]]:
    """Group decoded audio into pieces of about ``piece_s`` seconds.

    Each piece ends at a quiet moment, so a word is rarely cut in two. Yields
    (where the piece starts in samples, its audio).
    """
    target, search = int(piece_s * SAMPLE_RATE), int(search_s * SAMPLE_RATE)
    parts: list[np.ndarray] = []
    size = offset = 0
    for block in blocks:
        parts.append(block)
        size += len(block)
        if size < target:
            continue
        audio = np.concatenate(parts)
        cut = _quietest(audio, max(0, target - search), target)
        yield offset, audio[:cut]
        parts, size, offset = [audio[cut:]], size - cut, offset + cut
    if size:
        yield offset, np.concatenate(parts)


# Turning phrases into the transcript ----------------------------------------------


def _bare(text: str) -> str:
    """Text without case or punctuation, for spotting a phrase said over and over."""
    return " ".join(re.sub(r"[^\w\s']", " ", text.lower()).split())


def without_loops(text: str, times: int = 4) -> str:
    """Take out Whisper going round in circles within a phrase.

    In stretches it can't make out, Whisper can repeat a word or a few words
    dozens of times ("centre centre centre ..."). Up to five words said
    ``times`` times or more in a row are kept once: the last time, which has
    the punctuation that ends them. People rarely repeat themselves four times
    over; when they do ("no, no, no, no") little is lost.
    """
    words = text.split()
    keys = [_bare(word) for word in words]
    kept: list[str] = []
    i = 0
    while i < len(words):
        for size in range(1, 6):
            gram = keys[i : i + size]
            count = 1
            while len(gram) == size and keys[i + count * size : i + (count + 1) * size] == gram:
                count += 1
            if count >= times:
                kept += words[i + (count - 1) * size : i + count * size]
                i += count * size
                break
        else:
            kept.append(words[i])
            i += 1
    return " ".join(kept)


class _Writer:
    """Adds Whisper's phrases from a file to its transcript.

    Whisper sometimes gets stuck in a stretch it can't make out: on a phrase
    ("Yeah. Yeah. Yeah."), so one the same as the one before is left out, or
    within one (see without_loops).
    Tidying (see tidy.py) works as for live meetings, except that Whisper's
    phrases from a file often stop mid-sentence, so the next one carries on
    without a capital, unless it starts a paragraph after a long pause.
    """

    def __init__(self, session: Session):
        self.session = session
        self.context = session.plain_text()[-CONTEXT_CHARS:]
        self.last = ""

    def add(self, start: float, end: float, text: str, tidy: bool, names: frozenset[str]) -> Block | None:
        text = without_loops(text)
        bare = _bare(text)
        if not bare or bare == self.last:
            return None
        self.last = bare
        last = self.session.blocks[-1] if self.session.blocks else None
        carries_on = (
            bool(self.context)
            and not self.context.endswith((".", "?", "!"))
            and (last is None or start - last.end < PARAGRAPH_GAP_S)
        )
        clean = tidy_speech(text, names, carries_on=carries_on)
        if clean[:1].islower() and not carries_on:
            clean = clean[0].upper() + clean[1:]
        text = clean if tidy else text
        if not text:
            return None
        # Whisper copies the style of the text it's shown, so it's shown tidy text either way.
        self.context = f"{self.context} {clean}".strip()[-CONTEXT_CHARS:]
        block = self.session.add_text(start, end, text, None)
        if tidy and block.text == text and text[:1].islower():
            # A paragraph that starts mid-sentence (they're kept under a minute) still starts with a capital.
            block.text = text[0].upper() + text[1:]
        return block


# The queue ----------------------------------------------------------------------


class _Stopped(Exception):
    """The file was cancelled, or Scribe is quitting."""


@dataclass
class Job:
    session: Session
    upload: Path  # Scribe's copy of the recording
    state: str = QUEUED
    error: str = ""
    began: float = 0.0  # when this run started (monotonic clock), for the time left
    began_at: float = 0.0  # where in the recording it started
    levels: list[float] | None = None  # how loud it is throughout, once measured (see levels())
    cancelled: threading.Event = field(default_factory=threading.Event)
    idle: threading.Event = field(default_factory=threading.Event)  # not being worked on

    def __post_init__(self) -> None:
        self.idle.set()

    @property
    def id(self) -> str:
        return self.session.id

    @property
    def source(self) -> Source:
        if self.session.source is None:
            raise RuntimeError("A file's transcript always has a source")
        return self.session.source

    def seconds_left(self) -> float | None:
        """An estimate of how long the rest will take, once there's enough to go on."""
        stop = self.source.stop
        if self.state != TRANSCRIBING or stop is None:
            return None
        spent = time.monotonic() - self.began
        progressed = self.source.done - self.began_at
        if spent < 4 or progressed <= 0:
            return None
        return max(0.0, (stop - self.source.done) * spent / progressed)

    def to_dict(self) -> dict:
        left = self.seconds_left()
        source = self.source
        return {
            "id": self.id,
            "title": self.session.title,
            "name": source.name,
            "state": self.state,
            # Of the part being transcribed, so progress is the share of that done.
            "duration": source.length(),
            "done": round(max(0.0, source.done - source.start), 1),
            "seconds_left": round(left) if left is not None else None,
            "error": self.error,
            "has_text": self.session.has_text(),
            "has_levels": self.levels is not None,
        }


def _clean_name(name: str) -> str:
    name = Path(name.replace("\\", "/")).name
    name = " ".join(re.sub(r"[\x00-\x1f\x7f]", " ", name).split())[:200]
    return name or "Recording"


class FileJobs:
    """The files waiting to be transcribed, and the thread that works through them."""

    piece_s: float = PIECE_S

    def __init__(self, engine: Engine):
        self.engine = engine
        self.folder = engine.store.data_dir / "uploads"
        self._jobs: list[Job] = []
        self._lock = threading.Lock()
        self._changed = threading.Condition(self._lock)
        self._stopping = threading.Event()
        self._thread = threading.Thread(target=self._run, name="files", daemon=True)
        self._published = 0.0
        self._saved = 0.0

    def start(self) -> None:
        self._resume()
        self._thread.start()

    # Requests from other threads ----------------------------------------------------

    def add(self, name: str, data: Readable, size: int, draft: bool = True, choose: bool = False) -> Session:
        """Take in a recording of ``size`` bytes from ``data``, and queue it to be transcribed.

        With ``choose`` it waits instead for the user to choose the part to
        transcribe (see choose()). Its transcript is a draft, to be trimmed and
        saved in the page, unless ``draft`` is false (there's no page to do
        that in): then it's saved as it goes.
        """
        name = _clean_name(name)
        if size <= 0:
            raise UserError(f"“{name}” is empty.")
        if size > MAX_FILE_BYTES:
            raise UserError(f"“{name}” is too large: Scribe takes files up to {MAX_FILE_BYTES // 1024**3} GB.")
        self.folder.mkdir(parents=True, exist_ok=True)
        if shutil.disk_usage(self.folder).free < size + SPARE_DISK_BYTES:
            raise UserError(f"There isn't enough free disk space to take in “{name}”.")
        suffix = Path(name).suffix.lower()
        suffix = suffix if re.fullmatch(r"\.[a-z0-9]{1,8}", suffix) else ""
        fd, temporary = tempfile.mkstemp(dir=self.folder, prefix=".incoming-", suffix=suffix)
        incoming = Path(temporary)
        try:
            with os.fdopen(fd, "wb") as out:
                remaining = size
                while remaining:
                    chunk = data.read(min(remaining, 1 << 20))
                    if not chunk:
                        raise UserError(f"“{name}” didn't arrive in full. Try adding it again.")
                    out.write(chunk)
                    remaining -= len(chunk)
            duration = probe(incoming, name)
            store = self.engine.store
            session = store.create(title=Path(name).stem, model=self.engine.transcriber.model_name)
            session.kind = self.engine.settings.get("kind")
            session.source = Source(name=name, duration=duration, chosen=not choose)
            session.draft = draft
            upload = self.folder / f"{session.id}{suffix}"
            os.replace(incoming, upload)
        except BaseException:
            incoming.unlink(missing_ok=True)
            raise
        self.engine.save(session)
        job = Job(session, upload, state=QUEUED if session.source.chosen else READY_TO_START)
        with self._lock:
            self._jobs.append(job)
            self._changed.notify_all()
        log.info("Added %s (%s) as %s", name, format_offset(duration or 0), session.id)
        if job.state == READY_TO_START:
            self._measure_soon(job)
        self._publish(force=True)
        return session

    def choose(self, session_id: str, start: float, end: float | None) -> Session:
        """Transcribe the part of a waiting file from ``start`` to ``end`` seconds (None: to the end)."""
        with self._lock:
            job = next((j for j in self._jobs if j.id == session_id), None)
            if job is None or job.state != READY_TO_START:
                raise UserError("That recording isn't waiting to be transcribed.")
            source = job.source
            start = max(0.0, float(start))
            if end is not None and source.duration is not None and end >= source.duration - 0.5:
                end = None  # to the end, so nothing is lost if the length was a little out
            stop = end if end is not None else source.duration
            if stop is not None and stop - start < 1:
                raise UserError("Choose at least a second of the recording to transcribe.")
            source.start, source.end, source.done, source.chosen = start, end, start, True
            job.state = QUEUED
            self._changed.notify_all()
        self.engine.save(job.session)
        log.info("Will transcribe %s from %s to %s", source.name, format_offset(start), format_offset(stop or 0))
        self._publish(force=True)
        return job.session

    def levels(self, session_id: str) -> tuple[list[float] | None, float | None]:
        """A waiting file's loudness throughout (None until measured), and its length."""
        with self._lock:
            job = next((j for j in self._jobs if j.id == session_id), None)
        if job is None:
            raise KeyError(session_id)
        return job.levels, job.source.duration

    def upload(self, session_id: str) -> Path | None:
        """Scribe's copy of a file in the list, to play it while choosing the part to transcribe."""
        with self._lock:
            return next((job.upload for job in self._jobs if job.id == session_id), None)

    def _measure_soon(self, job: Job) -> None:
        threading.Thread(target=self._measure, args=(job,), name="levels", daemon=True).start()

    def _measure(self, job: Job) -> None:
        try:
            values, seconds = levels(job.upload, job.cancelled)
        except (av.FFmpegError, OSError) as exc:
            log.warning("Couldn't measure %s: %s", job.source.name, exc)
            values, seconds = [], 0.0
        if job.cancelled.is_set():
            return
        if job.source.duration is None and seconds:
            job.source.duration = seconds  # the file didn't say; now it's known
            self.engine.save(job.session)
        job.levels = values
        self._publish(force=True)

    def add_path(self, path: Path, draft: bool = True) -> Session:
        """Add a recording from this computer, e.g. one named on the command line."""
        try:
            with path.open("rb") as handle:
                return self.add(path.name, handle, path.stat().st_size, draft=draft)
        except FileNotFoundError:
            raise UserError(f"There's no file called “{path}”.") from None
        except IsADirectoryError:
            raise UserError(f"“{path}” is a folder, not a recording.") from None

    def cancel(self, session_id: str, delete: bool = False) -> str | None:
        """Stop transcribing a file, or put away a file that failed.

        A file being transcribed loses its transcript: it goes to the Trash if
        anything was transcribed. A failed one keeps what was done, unless
        ``delete``. Returns "trashed", "discarded" or "dismissed", or None if
        there's no such file.
        """
        with self._lock:
            job = next((j for j in self._jobs if j.id == session_id), None)
            if job is None:
                return None
            self._jobs.remove(job)
            job.cancelled.set()
            self._changed.notify_all()
        # The worker notices between phrases; wait so it isn't saving the transcript meanwhile.
        if not job.idle.wait(30):
            log.warning("Still busy with %s after cancelling it", job.source.name)
        job.upload.unlink(missing_ok=True)
        if job.state == FAILED and not delete:
            result = "dismissed"
            self.engine.bus.publish("meetings_changed")
        else:
            if job.session.has_text():
                self.engine.store.trash(job.session)
                result = "trashed"
            else:
                self.engine.store.discard(job.session)
                result = "discarded"
            self.engine.bus.publish("deleted", session_id=session_id)
            self.engine.bus.publish("meetings_changed")
        log.info("Cancelled %s (%s)", job.source.name, result)
        self._publish(force=True)
        return result

    def shutdown(self, timeout: float = 15.0) -> list[str]:
        """Stop after the phrase in hand. Returns the files left to finish next time."""
        self._stopping.set()
        with self._lock:
            self._changed.notify_all()
        if self._thread.is_alive():
            self._thread.join(timeout)
        with self._lock:
            return [job.source.name for job in self._jobs if job.state not in (FAILED, READY_TO_START)]

    # Views -------------------------------------------------------------------------

    def jobs(self) -> list[dict]:
        with self._lock:
            return [job.to_dict() for job in self._jobs]

    def ids(self) -> set[str]:
        with self._lock:
            return {job.id for job in self._jobs}

    def session(self, session_id: str) -> Session | None:
        """The transcript of a file in the list, as it's being written."""
        with self._lock:
            return next((job.session for job in self._jobs if job.id == session_id), None)

    def busy(self, session_id: str) -> bool:
        """Whether a file is still waiting or being transcribed."""
        with self._lock:
            return any(job.id == session_id and job.state != FAILED for job in self._jobs)

    def idle(self) -> bool:
        """Nothing left to transcribe (failed files, and files waiting for the user, aside)."""
        with self._lock:
            return all(job.state in (FAILED, READY_TO_START) for job in self._jobs)

    def _publish(self, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._published < 0.5:
            return
        self._published = now
        self.engine.bus.publish("files", files=self.jobs())

    # The worker thread ---------------------------------------------------------------

    def _resume(self) -> None:
        """Queue the files Scribe was transcribing when it last stopped."""
        if not self.folder.is_dir():
            return
        for path in sorted(self.folder.iterdir()):
            session = None
            if not path.name.startswith("."):  # dot files never finished arriving
                try:
                    session = self.engine.store.load(path.stem)
                except (KeyError, OSError, ValueError):
                    session = None
            if session is None or session.source is None or session.source.finished:
                path.unlink(missing_ok=True)  # its transcript is finished or gone
                continue
            if not session.source.chosen:
                job = Job(session, path, state=READY_TO_START)
                self._jobs.append(job)
                self._measure_soon(job)
                continue
            self._jobs.append(Job(session, path))
            log.info("Will carry on with %s from %s", session.source.name, format_offset(session.source.done))

    def _run(self) -> None:
        while not self._stopping.is_set():
            job = self._next()
            if job is None:
                continue
            try:
                self._transcribe(job)
            except _Stopped:
                pass
            except UserError as exc:
                self._fail(job, str(exc))
            except Exception as exc:  # shown with the file instead of ending the thread
                log.exception("Couldn't transcribe %s", job.source.name)
                self._fail(job, f"Something went wrong: {exc}")
            finally:
                job.idle.set()

    def _next(self) -> Job | None:
        """The next file to transcribe, once the speech model is ready."""
        with self._lock:
            while not self._stopping.is_set():
                job = next((j for j in self._jobs if j.state == QUEUED), None)
                if job is not None and self.engine.state != LOADING:
                    job.idle.clear()
                    return job
                self._changed.wait(timeout=1.0)
        return None

    def _transcribe(self, job: Job) -> None:
        engine, session, source = self.engine, job.session, job.source
        if engine.state == ERROR:
            raise UserError(engine.message)
        session.model = session.model or engine.transcriber.model_name
        self._begin(job)
        log.info("Transcribing %s from %s", source.name, format_offset(source.done))
        writer = _Writer(session)
        start = source.done
        sound = decode(job.upload, start)
        if source.end is not None:
            sound = _until(sound, round((source.end - start) * SAMPLE_RATE))
        try:
            for offset, audio in pieces(sound, self.piece_s):
                base = start + offset / SAMPLE_RATE
                vocabulary = engine.settings.get("vocabulary")
                for segment in engine.transcriber.transcribe_file(
                    audio,
                    prompt=context_prompt(writer.context),
                    hotwords=f"Names and terms: {vocabulary}." if vocabulary else "",
                ):
                    self._check(job)
                    block = writer.add(
                        base + segment.start,
                        base + segment.end,
                        segment.text,
                        tidy=engine.settings.get("tidy_speech") == "on",
                        names=names_in(vocabulary),
                    )
                    if block is not None:
                        engine.bus.publish("block", session_id=session.id, block=block.to_dict())
                    source.done = max(source.done, base + segment.end)
                    self._progress(job)
                self._check(job)
                source.done = base + len(audio) / SAMPLE_RATE
                session.dirty = True
                self._progress(job)
        except av.FFmpegError as exc:
            raise UserError(f"Couldn't read all of “{source.name}”: {exc}") from exc
        self._check(job)
        self._finish(job)

    def _begin(self, job: Job) -> None:
        job.state = TRANSCRIBING
        job.began = time.monotonic()
        job.began_at = job.source.done
        self._publish(force=True)

    def _check(self, job: Job) -> None:
        """Stop if the file was cancelled or Scribe is quitting.

        Without a graphics card the model can't keep up with a meeting and a
        file at once, so the file waits while a meeting is being recorded.
        """
        while True:
            if job.cancelled.is_set():
                raise _Stopped
            if self._stopping.is_set():
                job.session.dirty = True
                self.engine.save(job.session)  # what's done so far, to carry on from next time
                raise _Stopped
            if self.engine.transcriber.on_gpu or self.engine.state != RECORDING:
                break
            if job.state != WAITING:
                job.state = WAITING
                self._publish(force=True)
            self._stopping.wait(0.5)
        if job.state == WAITING:
            self._begin(job)

    def _progress(self, job: Job) -> None:
        self._publish()
        now = time.monotonic()
        if now - self._saved >= self.engine.autosave_s:
            self._saved = now
            job.session.dirty = True
            self.engine.save(job.session)

    def _finish(self, job: Job) -> None:
        session, source = job.session, job.source
        source.finished = True
        if source.end is None and (source.duration is None or abs(source.duration - source.done) < 5):
            source.duration = source.done
        session.ended_at = now_local()
        session.dirty = True
        self.engine.save(session)
        with self._lock:
            if job in self._jobs:
                self._jobs.remove(job)
        job.upload.unlink(missing_ok=True)
        seconds = time.monotonic() - job.began
        log.info("Transcribed %s in %.0f s", source.name, seconds)
        path = str(self.engine.store.folder / session.txt_name) if session.txt_name else ""
        self.engine.bus.publish(
            "file_finished", session_id=session.id, name=source.name, path=path, seconds=seconds, draft=session.draft
        )
        self.engine.bus.publish("meetings_changed")
        self._publish(force=True)

    def _fail(self, job: Job, message: str) -> None:
        if job.cancelled.is_set():
            return
        session = job.session
        job.state, job.error = FAILED, message
        job.upload.unlink(missing_ok=True)
        if session.has_text():
            session.dirty = True
            self.engine.save(session)  # keep what was done; it says how far it got
        else:
            self.engine.store.discard(session)
        log.warning("Couldn't transcribe %s: %s", job.source.name, message)
        self.engine.bus.publish("file_failed", session_id=session.id, name=job.source.name, message=message)
        self._publish(force=True)
