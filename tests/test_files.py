"""Transcribing recording files, with a stand-in for the model.

Test recordings are WAV files of "words": half a second of sound, half a
second of silence. Each word's loudness says which word it is, so the fake
transcriber can name it wherever the audio was cut into pieces, and the tests
can check every word arrives exactly once, in order.
"""

import base64
import io
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np

from scribe import audiobooks
from scribe.engine import LOADING, READY, Engine, UserError
from scribe.events import EventBus
from scribe.files import FAILED, QUEUED, READY_TO_START, FileJobs, _Writer, decode, levels, pieces, probe, without_loops
from scribe.server import ScribeServer
from scribe.sessions import SessionStore
from scribe.settings import Settings
from scribe.transcriber import SAMPLE_RATE, Segment

STEP = 300  # word i's level, in 16-bit sample values, is (i + 1) * STEP


def words_wav(path: Path, count: int, rate: int = SAMPLE_RATE, channels: int = 1) -> Path:
    samples: list[int] = []
    for i in range(count):
        samples += [(i + 1) * STEP] * (rate // 2) + [0] * (rate // 2)
    data = np.repeat(np.array(samples, dtype=np.int16)[:, None], channels, axis=1)
    with wave.open(str(path), "wb") as out:
        out.setnchannels(channels)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(data.tobytes())
    return path


class FakeTranscriber:
    model_name = "fake"
    device = "cuda"
    on_gpu = True

    def __init__(self):
        self.after_segment = None  # called after each phrase is handed over
        self.fail = False
        self.prompts = []

    def transcribe_file(self, audio, prompt="", hotwords=""):
        if self.fail:
            raise RuntimeError("the model fell over")
        self.prompts.append((prompt, hotwords))
        loud = np.abs(audio) > 0.001
        edges = np.flatnonzero(np.diff(np.concatenate([[False], loud, [False]]).astype(int)))
        for start, end in zip(edges[::2], edges[1::2]):
            word = round(float(np.median(audio[start:end])) * 32768 / STEP) - 1
            yield Segment(float(start) / SAMPLE_RATE, float(end) / SAMPLE_RATE, f"Word {word}.")
            if self.after_segment:
                self.after_segment()


def wait_until(condition, timeout=10.0):
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("Timed out")
        time.sleep(0.02)


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.store = SessionStore(self.tmp / "Transcripts")
        self.settings = Settings(self.tmp / "settings.json")
        self.transcriber = FakeTranscriber()
        self.engine = self.make_engine()
        self.jobs: list[FileJobs] = []

    def tearDown(self):
        for jobs in self.jobs:
            jobs.shutdown(timeout=5)
        self._tmp.cleanup()

    def make_engine(self) -> Engine:
        engine = Engine(self.transcriber, self.store, EventBus(), self.settings, autostart=False)  # ty: ignore[invalid-argument-type]
        engine.state = READY  # as if the model had loaded
        return engine

    def make_jobs(self, engine=None) -> FileJobs:
        jobs = FileJobs(engine or self.engine)
        jobs.piece_s = 7.3  # several pieces, cut in odd places
        self.jobs.append(jobs)
        jobs.start()
        return jobs

    def text(self, session_id):
        return self.store.load(session_id).plain_text()


class ReadingTest(Base):
    def test_decodes_any_rate_and_channels_to_16k_mono(self):
        path = words_wav(self.tmp / "stereo.wav", 3, rate=44100, channels=2)
        audio = np.concatenate(list(decode(path)))
        self.assertAlmostEqual(len(audio) / SAMPLE_RATE, 3.0, places=2)
        self.assertAlmostEqual(probe(path, "stereo.wav") or 0, 3.0, places=2)

    def test_levels_show_where_the_sound_is(self):
        path = words_wav(self.tmp / "w.wav", 4)
        values, seconds = levels(path)
        self.assertAlmostEqual(seconds, 4.0, places=2)
        self.assertEqual(len(values), 40)  # a tenth of a second each
        self.assertTrue(all(v > 0.3 for v in values[0:5]))  # word 0
        self.assertTrue(all(v == 0 for v in values[5:10]))  # the silence after it

    def test_decoding_can_start_part_way(self):
        path = words_wav(self.tmp / "w.wav", 4)
        audio = np.concatenate(list(decode(path, start=1.5)))
        self.assertEqual(len(audio), int(2.5 * SAMPLE_RATE))
        self.assertAlmostEqual(float(audio[SAMPLE_RATE // 2 + 10]) * 32768, 3 * STEP, delta=1)  # word 2

    def test_a_file_without_sound_is_refused(self):
        notes = self.tmp / "notes.txt"
        notes.write_text("hello " * 1000)
        with self.assertRaises(UserError):
            probe(notes, "notes.txt")

    def test_pieces_end_in_silence_and_lose_nothing(self):
        audio = np.concatenate(list(decode(words_wav(self.tmp / "w.wav", 30))))
        cuts = list(pieces(iter(np.array_split(audio, 50)), piece_s=7.3, search_s=2))
        self.assertGreater(len(cuts), 3)
        self.assertTrue(np.array_equal(np.concatenate([a for _, a in cuts]), audio))
        for offset, piece in cuts[1:]:
            self.assertEqual(piece[0], 0)  # cut in a pause, not through a word
            self.assertEqual(audio[offset - 1], 0)


class WriterTest(Base):
    def test_repeats_left_out_and_sentences_carry_on(self):
        session = self.store.create()
        writer = _Writer(session)
        for i, text in enumerate(["So the thing is", "um, we ship it.", "Yeah.", "Yeah.", "yeah", "OK."]):
            writer.add(i * 0.5, i * 0.5 + 0.4, text, tidy=True, names=frozenset())
        self.assertEqual(session.plain_text(), "So the thing is we ship it. Yeah. OK.")

    def test_a_paragraph_after_a_long_pause_starts_a_sentence(self):
        session = self.store.create()
        writer = _Writer(session)
        writer.add(0, 1, "On that", tidy=True, names=frozenset())
        writer.add(1.2, 2, "and this", tidy=True, names=frozenset())
        writer.add(9, 10, "so that's one example", tidy=True, names=frozenset())
        self.assertEqual(session.plain_text(), "On that and this\n\nSo that's one example")

    def test_a_paragraph_cut_mid_sentence_still_starts_with_a_capital(self):
        session = self.store.create()
        writer = _Writer(session)
        for i in range(0, 64, 2):  # one long run of speech, so the paragraph is cut after a minute
            writer.add(i, i + 1.9, f"and so on {i}", tidy=True, names=frozenset())
        self.assertEqual(len(session.blocks), 2)
        self.assertTrue(session.blocks[1].text.startswith("And so on"))

    def test_loops_within_a_phrase_are_kept_once(self):
        self.assertEqual(without_loops("We're at the centre centre centre centre centre centre."), "We're at the centre.")
        self.assertEqual(
            without_loops("It's at the bottom of the bottom of the bottom of the bottom of the page"),
            "It's at the bottom of the page",
        )
        self.assertEqual(without_loops("No, no, no. Fine."), "No, no, no. Fine.")  # three times is speech

    def test_untidied_text_is_word_for_word(self):
        session = self.store.create()
        writer = _Writer(session)
        writer.add(0, 1, "Um, so.", tidy=False, names=frozenset())
        self.assertEqual(session.plain_text(), "Um, so.")


class SilenceTest(unittest.TestCase):
    """Whisper's "Thank you." over silence is dropped; the same words said aloud are kept."""

    def transcribe(self, audio, said):
        from types import SimpleNamespace

        from scribe.transcriber import Transcriber

        model = SimpleNamespace(
            transcribe=lambda *a, **k: (
                [SimpleNamespace(start=s, end=e, text=t, no_speech_prob=0.1, avg_logprob=-0.3) for s, e, t in said],
                None,
            )
        )
        transcriber = Transcriber.__new__(Transcriber)
        transcriber._model, transcriber.language = model, "en"  # ty: ignore[invalid-assignment]
        return [segment.text for segment in transcriber.transcribe_file(audio)]

    def test_thank_you_over_silence_is_dropped(self):
        audio = np.zeros(SAMPLE_RATE * 60, dtype=np.float32)
        audio[SAMPLE_RATE * 30 : SAMPLE_RATE * 31] = 0.01  # one second at -40 dBFS: a quiet, distant voice
        said = [(0, 30, " Thank you."), (30, 32, " Thank you."), (40, 45, " Okay, so, the next part.")]
        self.assertEqual(self.transcribe(audio, said), ["Thank you.", "Okay, so, the next part."])


class JobsTest(Base):
    def add(self, jobs, count, name="Interview.wav"):
        path = words_wav(self.tmp / name, count)
        with path.open("rb") as handle:
            return jobs.add(name, handle, path.stat().st_size)

    def test_a_file_becomes_a_finished_transcript(self):
        self.settings.update(vocabulary="Priya, OKRs")
        jobs = self.make_jobs()
        session = self.add(jobs, 20)
        wait_until(jobs.idle)
        saved = self.store.load(session.id)
        self.assertEqual(saved.title, "Interview")
        self.assertEqual(saved.plain_text(), " ".join(f"Word {i}." for i in range(20)))
        self.assertTrue(saved.source and saved.source.finished)
        self.assertAlmostEqual(saved.elapsed(), 20.0, places=1)
        self.assertEqual(list(jobs.folder.iterdir()), [])  # Scribe's copy is gone
        # A draft: nothing is in the transcripts folder until it's checked over and saved.
        self.assertTrue(saved.draft)
        self.assertEqual([p for p in self.store.folder.iterdir() if p.is_file()], [])
        saved.set_draft(False)
        self.store.save(saved)
        text = (self.store.folder / saved.txt_name).read_text()
        self.assertIn("Transcribed from Interview.wav (0 min)", text)
        self.assertIn("[00:00:00]  Word 0. Word 1.", text)  # words half a second apart make one paragraph
        self.assertTrue(all(hotwords == "Names and terms: Priya, OKRs." for _, hotwords in self.transcriber.prompts))

    def test_without_the_page_a_file_is_saved_as_it_goes(self):
        jobs = self.make_jobs()
        session = jobs.add_path(words_wav(self.tmp / "Talk.wav", 4), draft=False)
        wait_until(jobs.idle)
        saved = self.store.load(session.id)
        self.assertFalse(saved.draft)
        self.assertIn("Word 3.", (self.store.folder / saved.txt_name).read_text())

    def test_only_the_chosen_part_is_transcribed(self):
        jobs = self.make_jobs()
        path = words_wav(self.tmp / "Lesson.wav", 20)
        with path.open("rb") as handle:
            session = jobs.add("Lesson.wav", handle, path.stat().st_size, choose=True)
        wait_until(lambda: jobs.jobs()[0]["has_levels"])
        time.sleep(0.2)
        self.assertEqual(jobs.jobs()[0]["state"], READY_TO_START)  # nothing happens until it's started
        self.assertFalse(self.store.load(session.id).has_text())
        jobs.choose(session.id, 5.0, 12.0)
        wait_until(jobs.idle)
        saved = self.store.load(session.id)
        self.assertEqual(saved.plain_text(), " ".join(f"Word {i}." for i in range(5, 12)))
        self.assertEqual(saved.blocks[0].start, 5.0)  # times are still times in the recording
        self.assertAlmostEqual(saved.elapsed(), 7.0)
        saved.set_draft(False)
        self.store.save(saved)
        self.assertIn("Transcribed from Lesson.wav (00:00:05 to 00:00:12, 0 min)", (self.store.folder / saved.txt_name).read_text())

    def test_a_file_waiting_to_be_started_still_waits_after_a_restart(self):
        jobs = self.make_jobs()
        path = words_wav(self.tmp / "Lesson.wav", 3)
        with path.open("rb") as handle:
            session = jobs.add("Lesson.wav", handle, path.stat().st_size, choose=True)
        self.assertEqual(jobs.shutdown(), [])  # nothing to carry on with: it hadn't started
        again = self.make_jobs(self.make_engine())
        self.assertEqual([(j["id"], j["state"]) for j in again.jobs()], [(session.id, READY_TO_START)])
        again.choose(session.id, 0, None)
        wait_until(again.idle)
        self.assertEqual(self.text(session.id), "Word 0. Word 1. Word 2.")

    def test_a_stopped_file_carries_on_where_it_left_off(self):
        reached, release = threading.Event(), threading.Event()
        count = [0]

        def after_segment():
            count[0] += 1
            if count[0] == 9:
                reached.set()
                release.wait(5)

        self.transcriber.after_segment = after_segment
        jobs = self.make_jobs()
        session = self.add(jobs, 25)
        self.assertTrue(reached.wait(5))
        stopping = threading.Thread(target=jobs.shutdown)
        stopping.start()
        release.set()
        stopping.join(5)
        unfinished = self.store.load(session.id)
        self.assertFalse(unfinished.source and unfinished.source.finished)
        self.assertEqual(unfinished.plain_text(), " ".join(f"Word {i}." for i in range(9)))

        self.transcriber.after_segment = None
        again = self.make_jobs(self.make_engine())  # as when Scribe next starts
        wait_until(again.idle)
        self.assertEqual(self.text(session.id), " ".join(f"Word {i}." for i in range(25)))

    def test_cancelling_leaves_nothing_behind(self):
        self.engine.state = LOADING  # so it stays queued
        jobs = self.make_jobs()
        session = self.add(jobs, 5)
        self.assertEqual(jobs.cancel(session.id), "discarded")
        self.assertEqual(list(jobs.folder.iterdir()), [])
        self.assertEqual(self.store.list_meetings(), [])
        self.assertEqual(jobs.jobs(), [])

    def test_a_failure_is_reported_and_can_be_dismissed(self):
        self.transcriber.fail = True
        jobs = self.make_jobs()
        session = self.add(jobs, 3)
        wait_until(lambda: jobs.jobs()[0]["state"] == FAILED)
        self.assertIn("the model fell over", jobs.jobs()[0]["error"])
        self.assertEqual(jobs.cancel(session.id), "dismissed")
        self.assertEqual(jobs.jobs(), [])

    def test_something_that_isnt_a_recording_is_refused_at_once(self):
        jobs = self.make_jobs()
        with self.assertRaises(UserError):
            jobs.add("notes.txt", io.BytesIO(b"hello " * 1000), 6000)
        self.assertEqual(list(jobs.folder.iterdir()), [])
        self.assertEqual(jobs.jobs(), [])


class UploadTest(Base):
    def setUp(self):
        super().setUp()
        self.engine.state = LOADING  # files wait, so the test sees them queued
        self.files = self.make_jobs()
        self.server = ScribeServer(("127.0.0.1", 0), self.engine, self.store, self.files)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = self.server.url

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def post(self, path, body: bytes, content_type: str, headers=None):
        request = urllib.request.Request(
            self.url + path, data=body, method="POST", headers={"Content-Type": content_type, **(headers or {})}
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            with error:
                return error.code, json.load(error)

    def test_adding_a_recording(self):
        body = words_wav(self.tmp / "w.wav", 3).read_bytes()
        name = {"X-Filename": "Caf%C3%A9%20chat.wav"}
        # Only raw file bodies are taken: other websites can't send those without permission.
        for refused in ("application/json", "text/plain", "multipart/form-data"):
            self.assertEqual(self.post("api/files", body, refused, name)[0], 403)
        status, session = self.post("api/files", body, "application/octet-stream", name)
        self.assertEqual(status, 200)
        self.assertEqual(session["title"], "Café chat")
        self.assertEqual(session["source"]["name"], "Café chat.wav")

        with urllib.request.urlopen(self.url + "api/files", timeout=5) as response:
            self.assertEqual([f["id"] for f in json.load(response)["files"]], [session["id"]])
        # While it's being transcribed it's listed with the files, not the meetings.
        with urllib.request.urlopen(self.url + "api/meetings", timeout=5) as response:
            self.assertEqual(json.load(response)["meetings"], [])

        status, answer = self.post(f"api/files/{session['id']}/cancel", b"{}", "application/json")
        self.assertEqual((status, answer), (200, {"result": "discarded"}))

    def get(self, path, headers=None):
        request = urllib.request.Request(self.url + path, headers=headers or {})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, dict(response.headers), response.read()
        except urllib.error.HTTPError as error:
            with error:
                return error.code, dict(error.headers), error.read()

    def test_choosing_the_part_to_transcribe(self):
        body = words_wav(self.tmp / "w.wav", 6).read_bytes()
        status, session = self.post("api/files", body, "application/octet-stream", {"X-Filename": "Talk.wav"})
        sid = session["id"]
        self.assertEqual(self.files.jobs()[0]["state"], READY_TO_START)
        wait_until(lambda: self.files.jobs()[0]["has_levels"])
        status, _, data = self.get(f"api/files/{sid}/levels")
        answer = json.loads(data)
        self.assertEqual((status, len(answer["levels"])), (200, 60))
        self.assertAlmostEqual(answer["duration"], 6.0, places=1)

        # Played in the page, seeking by asking for parts of it.
        status, headers, data = self.get(f"api/files/{sid}/audio", {"Range": "bytes=10-19"})
        self.assertEqual((status, data), (206, body[10:20]))
        self.assertEqual(headers["Content-Range"], f"bytes 10-19/{len(body)}")
        self.assertEqual(headers["Cross-Origin-Resource-Policy"], "same-origin")
        self.assertEqual(self.get(f"api/files/{sid}/audio")[2], body)
        self.assertEqual(self.get(f"api/files/{sid}/audio", {"Sec-Fetch-Site": "cross-site"})[0], 403)

        self.assertEqual(self.call(f"api/files/{sid}/start", {"start": 4, "end": 4.5})[0], 409)  # too short
        status, started = self.call(f"api/files/{sid}/start", {"start": 2, "end": None})
        self.assertEqual(status, 200)
        self.assertEqual((started["source"]["start"], started["source"]["end"]), (2.0, None))
        self.assertEqual(self.files.jobs()[0]["state"], QUEUED)
        self.assertEqual(self.call(f"api/files/{sid}/start", {"start": 0})[0], 409)  # already started

    def call(self, path, body=None):
        return self.post(path, json.dumps(body or {}).encode(), "application/json")

    def test_document_is_local_and_separate_from_transcription(self):
        path = "api/audiobooks/document"
        name = {"X-Filename": "Chapter.txt"}
        self.assertEqual(self.post(path, b"Words", "text/plain", name)[0], 403)
        self.assertEqual(self.post(path, b"Words", "application/octet-stream", name), (200, {"text": "Words"}))
        self.assertEqual(self.files.jobs(), [])
        self.assertEqual(self.store.list_meetings(), [])

    def test_audiobook_generation_download_and_cleanup(self):
        route = "api/audiobooks"
        worker = self.tmp / "fake.py"
        worker.write_text("""
import json, sys, time, wave
from pathlib import Path

job = json.load(sys.stdin)
with wave.open("voice.wav") as sample:
    assert sample.getframerate() == 24000 and sample.getnchannels() == 1
    assert 4 * 24000 < sample.getnframes() < 6 * 24000
Path("voice.wav").unlink()
print("passage 0", flush=True)
if job["preview"]:
    time.sleep(60)  # cancelled by the test
for fmt in ("wav", "mp3", "m4a"):
    Path("book." + fmt).write_bytes(fmt.encode() + b"-audio")
print("passage 1", flush=True)
""")
        sample = words_wav(self.tmp / "speech.wav", 12, rate=44100, channels=2)
        body = {"text": "A short passage.", "title": "A café", "sample": base64.b64encode(sample.read_bytes()).decode()}
        books = self.server.books
        with patch.multiple(audiobooks, PYTHON=Path(sys.executable), WORKER=worker, setup_error=lambda: ""):
            self.assertEqual(self.call(route, {**body, "sample": "broken"})[0], 409)
            self.assertEqual(self.call(route, body)[0], 200)
            wait_until(lambda: books.snapshot()["active"] is None)
            result, = books.snapshot()["outputs"]
            self.assertNotIn(body["text"], str(books.snapshot()))
            url = f"{route}/{result['id']}"
            folder = books.audio(result["id"], "wav")[0].parent
            self.assertFalse((folder / "voice.wav").exists())
            for fmt in ("mp3", "m4a", "wav"):
                status, headers, data = self.get(f"{url}.{fmt}?download=1")
                self.assertEqual((status, data), (200, f"{fmt}-audio".encode()))
                self.assertIn(f"A%20caf%C3%A9.{fmt}", headers["Content-Disposition"])
            self.assertEqual(self.get(url + ".wav", {"Range": "bytes=1-3"})[2], b"av-")
            self.assertEqual(self.get(url + ".wav", {"Sec-Fetch-Site": "cross-site"})[0], 403)

            status, state = self.call(route, {**body, "preview": True})
            self.assertEqual(status, 200)
            wait_until(lambda: books.snapshot()["active"]["done"] == 0)
            self.assertEqual(self.call(route, {"text": "Concurrent."})[0], 409)
            self.assertEqual(self.call(f"{route}/{state['active']['id']}/cancel")[0], 200)
            wait_until(lambda: books.snapshot()["active"] is None)
            self.assertEqual(books.snapshot()["outputs"], [result])
            self.assertEqual(self.call(route + "/clear")[0], 200)
            self.assertFalse(folder.exists())
            self.assertNotEqual(self.get(url + ".wav")[0], 200)

    def test_a_draft_is_trimmed_then_saved(self):
        body = words_wav(self.tmp / "w.wav", 3).read_bytes()
        status, session = self.post("api/files?start=now", body, "application/octet-stream", {"X-Filename": "Lesson.wav"})
        self.assertEqual(status, 200)
        sid = session["id"]
        self.assertEqual(self.files.jobs()[0]["state"], QUEUED)
        # Not while it's still being transcribed.
        self.assertEqual(self.call(f"api/meetings/{sid}/save")[0], 409)
        self.engine.state = READY
        wait_until(self.files.idle)
        # Three paragraphs, so there's something to cut.
        draft = self.store.load(sid)
        draft.blocks = []
        for i, text in enumerate(["Before we start.", "The lesson.", "After it."]):
            draft.add_text(i * 30, i * 30 + 1, text, None)
        self.store.save(draft)
        ids = [b.id for b in draft.blocks]
        self.assertEqual(self.call(f"api/meetings/{sid}/archive")[0], 409)  # save it first

        status, answer = self.call(f"api/meetings/{sid}/cut", {"blocks": [ids[0], ids[2]]})
        self.assertEqual(status, 200)
        self.assertEqual([b["text"] for b in answer["session"]["blocks"]], ["The lesson."])
        status, back = self.call(f"api/meetings/{sid}/put-back", {"blocks": answer["cut"][:1]})  # undo, partly
        self.assertEqual([b["text"] for b in back["blocks"]], ["Before we start.", "The lesson."])
        self.call(f"api/meetings/{sid}/cut", {"blocks": [ids[0]]})
        self.assertEqual([p for p in self.store.folder.iterdir() if p.is_file()], [])

        status, saved = self.call(f"api/meetings/{sid}/save")
        self.assertEqual(status, 200)
        self.assertFalse(saved["draft"])
        text = Path(saved["path"]).read_text()
        self.assertIn("The lesson.", text)
        self.assertNotIn("Before we start", text)
        self.assertNotIn("After it", text)
        # Saved transcripts aren't cut this way, and saving again does nothing.
        self.assertEqual(self.call(f"api/meetings/{sid}/cut", {"blocks": [ids[1]]})[0], 409)
        self.assertEqual(self.call(f"api/meetings/{sid}/save")[0], 409)


if __name__ == "__main__":
    unittest.main()
