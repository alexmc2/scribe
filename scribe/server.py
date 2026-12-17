"""The local web server behind the Scribe window.

It only listens on this computer (127.0.0.1) by default. Requests that change
anything must be JSON (or, to add a recording, the file's raw bytes) and come
from Scribe's own address, so other websites open in the browser can't drive it.
"""

from __future__ import annotations

import json
import logging
import mimetypes
import queue
import re
import subprocess
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import cast
from urllib.parse import parse_qs, quote, unquote, urlsplit

from . import audio, audiobooks, documents
from .engine import PAUSED, RECORDING, Engine, UserError
from .files import MAX_FILE_BYTES, FileJobs
from .sessions import Block, Session, SessionStore, render_markdown, render_text, summarize

log = logging.getLogger(__name__)

WEB_DIR = Path(__file__).parent / "web"


def input_choices() -> dict:
    """The options for the Microphone and Computer audio pickers."""
    sources = audio.list_sources()
    mic_default, monitor_default = audio.default_names()
    by_name = {s.name: s for s in sources}

    def option(source: audio.Source) -> dict:
        return {"value": source.name, "label": source.label, "detail": source.detail, "icon": source.icon}

    def default(name: str, for_microphone: bool) -> dict:
        choice = {"value": "default", "label": "System default", "icon": "default", "warning": False}
        current = by_name.get(name)
        if for_microphone and (current is None or current.is_monitor):
            # The default input can be an output's monitor (what you hear), so
            # Scribe records a real microphone instead; say which.
            fallback = by_name.get(audio.resolve_microphone(sources))
            choice["detail"] = f"Using {fallback.label} ({fallback.detail.lower()})" if fallback else "No microphone found"
            choice["warning"] = fallback is None
        elif current is None:
            choice["detail"] = "Follows your sound settings"
        else:
            choice["detail"] = f"Currently {current.label}"
        return choice

    off = {"value": "off", "label": "Off", "detail": "Don't record this", "icon": "off"}
    return {
        "microphone": [default(mic_default, True)]
        + [option(s) for s in sources if not s.is_monitor]
        + [off],
        "computer_audio": [default(monitor_default, False)]
        + [option(s) for s in sources if s.is_monitor]
        + [off],
    }


class ScribeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, engine: Engine, store: SessionStore, files: FileJobs):
        super().__init__(address, Handler)
        self.engine = engine
        self.store = store
        self.files = files
        self.books = audiobooks.Audiobooks(engine.bus, getattr(engine.transcriber, "requested_device", "auto"))
        self.closing = threading.Event()

    def shutdown(self):
        super().shutdown()
        self.books.shutdown()

    @property
    def url(self) -> str:
        host, port = self.server_address[:2]
        return f"http://{'127.0.0.1' if host in ('', '0.0.0.0') else host}:{port}/"


ROUTES: list[tuple[str, re.Pattern, str]] = [
    (method, re.compile(f"^{pattern}$"), name)
    for method, pattern, name in [
        ("GET", r"/", "index"),
        ("GET", r"/static/(?P<path>[\w./-]+)", "static"),
        ("GET", r"/api/state", "state"),
        ("GET", r"/api/events", "events"),
        ("GET", r"/api/inputs", "inputs"),
        ("POST", r"/api/inputs", "set_inputs"),
        ("POST", r"/api/vocabulary", "set_vocabulary"),
        ("POST", r"/api/tidy", "set_tidy"),
        ("POST", r"/api/kind", "set_kind"),
        ("POST", r"/api/recording/(?P<action>start|pause|resume|stop)", "recording"),
        ("GET", r"/api/meetings", "meetings"),
        ("GET", r"/api/meetings/(?P<id>[\w-]+)", "meeting"),
        ("GET", r"/api/meetings/(?P<id>[\w-]+)/export\.(?P<fmt>txt|md)", "export"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/title", "set_title"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/blocks/(?P<block>\d+)", "edit_block"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/blocks/(?P<block>\d+)/speaker", "set_speaker"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/speakers", "rename_speaker"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/reveal", "reveal"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/save", "save_draft"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/cut", "cut"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/put-back", "put_back"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/archive", "archive"),
        ("POST", r"/api/meetings/(?P<id>[\w-]+)/delete", "delete"),
        ("POST", r"/api/folder/open", "open_folder"),
        ("GET", r"/api/audiobooks", "audiobooks"),
        ("POST", r"/api/audiobooks/document", "document"),
        ("POST", r"/api/audiobooks", "read_book"),
        ("POST", r"/api/audiobooks/(?P<id>[a-f0-9]+)/cancel", "cancel_book"),
        ("POST", r"/api/audiobooks/clear", "clear_books"),
        ("GET", r"/api/audiobooks/(?P<id>[a-f0-9]+)\.(?P<fmt>mp3|m4a|wav)", "book_audio"),
        ("GET", r"/api/files", "files"),
        ("POST", r"/api/files", "add_file"),
        ("POST", r"/api/files/(?P<id>[\w-]+)/cancel", "cancel_file"),
        ("POST", r"/api/files/(?P<id>[\w-]+)/start", "start_file"),
        ("GET", r"/api/files/(?P<id>[\w-]+)/levels", "file_levels"),
        ("GET", r"/api/files/(?P<id>[\w-]+)/audio", "file_audio"),
    ]
]

# Raw files are read by their route. Other POST bodies are JSON.
UPLOADS = {"/api/files": MAX_FILE_BYTES, "/api/audiobooks/document": documents.MAX_DOCUMENT}

# What a recording is played as while choosing the part to transcribe.
AUDIO_TYPES = {
    ".m4a": "audio/mp4",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".flac": "audio/flac",
    ".webm": "audio/webm",
    ".aac": "audio/aac",
}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def scribe(self) -> ScribeServer:
        """The server this request came in on, with Scribe's engine and store."""
        return cast(ScribeServer, self.server)

    def log_message(self, format, *args):  # same signature as the base class
        log.debug("%s %s", self.address_string(), format % args)

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def _dispatch(self, method: str) -> None:
        url = urlsplit(self.path)
        upload = method == "POST" and url.path in UPLOADS
        limit = audiobooks.MAX_REQUEST if method == "POST" and url.path == "/api/audiobooks" else 1_000_000
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if not 0 <= length <= (UPLOADS[url.path] if upload else limit):
            self.close_connection = True
            return self._send_json({"error": "Request too large."}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        if upload:
            # The file is read by its route, perhaps not to the end, so the connection can't be reused.
            self.close_connection = True
            self._raw_body = b""
        else:
            # Read the whole body up front so a kept-alive connection never sees leftovers.
            self._raw_body = self.rfile.read(length) if length else b""
        if not self._trusted(method, upload):
            return self._send_json({"error": "Request refused."}, HTTPStatus.FORBIDDEN)
        for route_method, pattern, name in ROUTES:
            match = pattern.match(url.path)
            if match and route_method == method:
                try:
                    getattr(self, f"_{name}")(**match.groupdict(), query=parse_qs(url.query))
                except UserError as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.CONFLICT)
                except KeyError:
                    self._send_json({"error": "That meeting doesn't exist."}, HTTPStatus.NOT_FOUND)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                except Exception:  # answered as a 500; the details go to the log
                    log.exception("Request %s %s failed", method, self.path)
                    self._send_json({"error": "Something went wrong. See the log for details."}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return
        self._send_json({"error": "Not found."}, HTTPStatus.NOT_FOUND)

    def _trusted(self, method: str, upload: bool = False) -> bool:
        port = self.scribe.server_address[1]
        bound = self.scribe.server_address[0]
        if bound not in ("", "0.0.0.0", "::"):
            # Guard against DNS rebinding: only answer to the names Scribe is served on.
            allowed = {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}", f"{bound}:{port}"}
            if self.headers.get("Host", "") not in allowed:
                return False
        if method == "POST":
            # Neither JSON nor raw file bodies can be sent cross-site without a
            # CORS preflight, which is never granted.
            expected = "application/octet-stream" if upload else "application/json"
            return self.headers.get("Content-Type", "").split(";")[0].strip() == expected
        return True

    # Helpers --------------------------------------------------------------------

    def _body(self) -> dict:
        if not self._raw_body:
            return {}
        try:
            data = json.loads(self._raw_body)
        except ValueError:
            raise UserError("The request wasn't valid JSON.") from None
        return data if isinstance(data, dict) else {}

    def _send(self, body: bytes, content_type: str, status=HTTPStatus.OK, headers=None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, data, status=HTTPStatus.OK) -> None:
        self._send(json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8", status)

    def _session(self, session_id: str) -> Session:
        live = self.scribe.engine.session
        if live is not None and live.id == session_id:
            return live
        # A recording file's transcript, as it's being written.
        return self.scribe.files.session(session_id) or self.scribe.store.load(session_id)

    # Routes ---------------------------------------------------------------------

    def _index(self, query):
        self._static("index.html", query)

    def _static(self, path, query):
        target = (WEB_DIR / path).resolve()
        if WEB_DIR.resolve() not in target.parents or not target.is_file():
            return self._send_json({"error": "Not found."}, HTTPStatus.NOT_FOUND)
        content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type.endswith("javascript"):
            content_type += "; charset=utf-8"
        self._send(target.read_bytes(), content_type)

    def _state(self, query):
        self._send_json(self.scribe.engine.snapshot())

    def _events(self, query):
        """Server-sent events: a long-lived response the page listens to for live updates."""
        bus = self.scribe.engine.bus
        subscription = bus.subscribe()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            self._write_event("snapshot", self.scribe.engine.snapshot())
            self._write_event("files", {"files": self.scribe.files.jobs()})
            self._write_event("audiobooks", self.scribe.books.snapshot())
            while not self.scribe.closing.is_set():
                try:
                    kind, data = subscription.get(timeout=10)
                except queue.Empty:
                    self.wfile.write(b": keep-alive\n\n")
                    self.wfile.flush()
                    continue
                self._write_event(kind, data)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            bus.unsubscribe(subscription)

    def _write_event(self, kind: str, data: dict) -> None:
        payload = json.dumps(data, ensure_ascii=False)
        self.wfile.write(f"event: {kind}\ndata: {payload}\n\n".encode())
        self.wfile.flush()

    def _inputs(self, query):
        self._send_json(input_choices())

    def _set_inputs(self, query):
        body = self._body()
        engine = self.scribe.engine
        engine.set_inputs(
            str(body.get("microphone", engine.settings.get("microphone"))),
            str(body.get("computer_audio", engine.settings.get("computer_audio"))),
        )
        self._send_json(engine.snapshot())

    def _set_vocabulary(self, query):
        self.scribe.engine.set_vocabulary(str(self._body().get("text", "")))
        self._send_json({"ok": True})

    def _set_tidy(self, query):
        self.scribe.engine.set_tidy(bool(self._body().get("on", True)))
        self._send_json({"ok": True})

    def _set_kind(self, query):
        """Meeting or notes, for the meeting given (if any) and for new recordings."""
        body = self._body()
        session = self._session(str(body["id"])) if body.get("id") else None
        engine = self.scribe.engine
        engine.set_kind(str(body.get("kind", "")), session)
        self._send_json({"session": engine.session_payload(session) if session else None})

    def _recording(self, action, query):
        engine = self.scribe.engine
        if action == "start":
            engine.request("start", title=str(self._body().get("title", "")))
        else:
            engine.request(action)
        self._send_json(engine.snapshot())

    def _meetings(self, query):
        text = query.get("q", [""])[0]
        archived = query.get("archived", [""])[0] == "1"
        # Files still being transcribed are listed with their progress instead.
        in_progress = self.scribe.files.ids()
        meetings = [m for m in self.scribe.store.list_meetings(text, archived=archived) if m["id"] not in in_progress]
        engine = self.scribe.engine
        live = engine.session
        listed = (
            live is not None
            and live.archived == archived
            and (live.has_text() or engine.state in (RECORDING, PAUSED))
        )
        if listed and text.lower() in f"{live.title}\n{live.plain_text()}".lower():
            # The live meeting may not be on disk yet, and its newest words may not be saved.
            meetings = [m for m in meetings if m["id"] != live.id]
            meetings.insert(0, summarize(live))
        # How many are put away, for the "Archived" link under the list.
        archived_count = len(self.scribe.store.list_meetings(archived=True))
        self._send_json({"meetings": meetings, "archived_count": archived_count})

    def _meeting(self, id, query):
        self._send_json(self.scribe.engine.session_payload(self._session(id)))

    def _export(self, id, fmt, query):
        session = self._session(id)
        name = Path(session.txt_name or f"{session.id}.txt").stem
        body = render_text(session) if fmt == "txt" else render_markdown(session)
        content_type = "text/plain; charset=utf-8" if fmt == "txt" else "text/markdown; charset=utf-8"
        disposition = f"attachment; filename*=UTF-8''{quote(name)}.{fmt}"
        self._send(body.encode(), content_type, headers={"Content-Disposition": disposition})

    def _set_title(self, id, query):
        session = self._session(id)
        session.set_title(str(self._body().get("title", "")))
        self.scribe.engine.save(session)
        self.scribe.engine.bus.publish("meetings_changed")
        self._send_json(self.scribe.engine.session_payload(session))

    def _edit_block(self, id, block, query):
        body = self._body()
        session = self._session(id)
        base = body.get("base")
        edited = session.edit_block(int(block), str(body.get("text", "")), str(base) if base is not None else None)
        self.scribe.engine.save(session)
        self.scribe.engine.bus.publish("block", session_id=session.id, block=edited.to_dict())
        self._send_json(edited.to_dict())

    def _set_speaker(self, id, block, query):
        """Label one paragraph with who said it; an empty name removes the label."""
        name = self._body().get("name")
        session = self._session(id)
        edited = session.set_speaker(int(block), str(name) if name is not None else None)
        self.scribe.engine.save(session)
        self.scribe.engine.bus.publish("block", session_id=session.id, block=edited.to_dict())
        self._send_json(edited.to_dict())

    def _rename_speaker(self, id, query):
        """Relabel every paragraph by one speaker, e.g. "Others" to "Priya"."""
        body = self._body()
        old, new = body.get("from"), body.get("to")
        if not isinstance(old, str) or not old:
            raise UserError("Say which speaker to rename.")
        session = self._session(id)
        changed = session.rename_speaker(old, str(new) if new is not None else None)
        self.scribe.engine.save(session)
        for block in changed:
            self.scribe.engine.bus.publish("block", session_id=session.id, block=block.to_dict())
        self._send_json({"blocks": [block.to_dict() for block in changed]})

    def _reveal(self, id, query):
        session = self._session(id)
        if not session.txt_name:
            return self._open_folder(query)  # nothing written yet
        path = self.scribe.store.folder / session.txt_name
        try:
            # Ask the file manager to open the folder with the transcript selected.
            subprocess.run(
                [
                    "gdbus", "call", "--session",
                    "--dest", "org.freedesktop.FileManager1",
                    "--object-path", "/org/freedesktop/FileManager1",
                    "--method", "org.freedesktop.FileManager1.ShowItems",
                    f"['{path.as_uri()}']", "",
                ],
                check=True, capture_output=True, timeout=5,
            )
        except (OSError, subprocess.SubprocessError):
            subprocess.Popen(["xdg-open", str(path.parent)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self._send_json({"ok": True})

    def _draft(self, id: str, doing: str) -> Session:
        """A recording's transcript that hasn't been saved yet, and is finished."""
        session = self._session(id)
        if not session.draft:
            raise UserError("This transcript has already been saved.")
        if self.scribe.files.busy(id):
            raise UserError(f"Wait until it's transcribed before {doing} it.")
        return session

    def _save_draft(self, id, query):
        """Save a checked-over transcript to the transcripts folder."""
        session = self._draft(id, "saving")
        if not session.has_text():
            raise UserError("There's nothing to save: no words are left in it.")
        engine = self.scribe.engine
        session.set_draft(False)
        engine.save(session)
        if not session.txt_name:  # couldn't be written; it's still a draft
            session.set_draft(True)
            engine.save(session)
            raise UserError(engine.save_error or "Couldn't save the transcript.")
        engine.bus.publish("meetings_changed")
        self._send_json(engine.session_payload(session))

    def _cut(self, id, query):
        """Take paragraphs out of a draft, e.g. everything before the meeting begins."""
        session = self._draft(id, "cutting")
        ids = self._body().get("blocks")
        if not isinstance(ids, list) or not all(isinstance(i, int) for i in ids):
            raise UserError("Say which paragraphs to cut.")
        removed = session.cut(set(ids))
        self.scribe.engine.save(session)
        self.scribe.engine.bus.publish("meetings_changed")
        self._send_json({"session": self.scribe.engine.session_payload(session), "cut": [b.to_dict() for b in removed]})

    def _put_back(self, id, query):
        """Undo a cut, given the paragraphs it took out."""
        session = self._draft(id, "changing")
        try:
            blocks = [Block.from_dict(b) for b in self._body().get("blocks", [])]
        except (TypeError, KeyError, ValueError):
            raise UserError("Those paragraphs can't be put back.") from None
        session.put_back(blocks)
        self.scribe.engine.save(session)
        self.scribe.engine.bus.publish("meetings_changed")
        self._send_json(self.scribe.engine.session_payload(session))

    def _archive(self, id, query):
        """Put a meeting away (or back): it's kept, but no longer in the list."""
        archived = bool(self._body().get("archived", True))
        session = self._session(id)
        engine = self.scribe.engine
        if archived and session.draft:
            raise UserError("Save it before archiving it.")
        if archived and session is engine.session and engine.state in (RECORDING, PAUSED):
            raise UserError("Stop recording before archiving this meeting.")
        if archived and self.scribe.files.busy(id):
            raise UserError("Wait until it's transcribed before archiving it.")
        session.set_archived(archived)
        engine.save(session)
        engine.bus.publish("meetings_changed")
        self._send_json(engine.session_payload(session))

    def _delete(self, id, query):
        if result := self.scribe.files.cancel(id, delete=True):
            return self._send_json({"ok": True, "result": result})  # a file's transcript, stopped part way
        self.scribe.engine.delete(self._session(id))
        self._send_json({"ok": True})

    def _open_folder(self, query):
        subprocess.Popen(
            ["xdg-open", str(self.scribe.store.folder)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        self._send_json({"ok": True})


    # Audiobooks --------------------------------------------------------------------

    def _audiobooks(self, query):
        self._send_json({
            "languages": audiobooks.LANGUAGES, "controls": audiobooks.CONTROLS,
            "setup": audiobooks.setup_error(), **self.scribe.books.snapshot(),
        })

    def _document(self, query):
        length = int(self.headers.get("Content-Length") or 0)
        name = unquote(self.headers.get("X-Filename", ""))
        self._send_json({"text": documents.document(name, self.rfile.read(length))})

    def _read_book(self, query):
        self.scribe.books.start(self._body())
        self._send_json(self.scribe.books.snapshot())

    def _cancel_book(self, id, query):
        self.scribe.books.cancel(id)
        self._send_json({"ok": True})

    def _clear_books(self, query):
        self.scribe.books.clear()
        self._send_json({"ok": True})

    def _book_audio(self, id, fmt, query):
        path, filename = self.scribe.books.audio(id, fmt)
        self._send_audio(path, filename if "download" in query else None)

    # Recording files ---------------------------------------------------------------

    def _files(self, query):
        self._send_json({"files": self.scribe.files.jobs()})

    def _add_file(self, query):
        """Take in a recording sent as raw bytes, its name in the X-Filename header.

        It waits for the part to transcribe to be chosen in the page, unless
        sent with ?start=now (as the command line does).
        """
        length = int(self.headers.get("Content-Length") or 0)
        name = unquote(self.headers.get("X-Filename", ""))
        choose = query.get("start", [""])[0] != "now"
        session = self.scribe.files.add(name, self.rfile, length, choose=choose)
        self._send_json(self.scribe.engine.session_payload(session))

    def _start_file(self, id, query):
        """Transcribe the part of a waiting recording chosen in the page."""
        body = self._body()
        try:
            start = float(body.get("start", 0))
            end = float(body["end"]) if body.get("end") is not None else None
        except (TypeError, ValueError):
            raise UserError("Those times aren't numbers.") from None
        session = self.scribe.files.choose(id, start, end)
        self._send_json(self.scribe.engine.session_payload(session))

    def _file_levels(self, id, query):
        levels, duration = self.scribe.files.levels(id)
        self._send_json({"levels": levels, "duration": duration})

    def _file_audio(self, id, query):
        """Play Scribe's copy of a recording, in parts as the player seeks (HTTP ranges)."""
        path = self.scribe.files.upload(id)
        if path is None or not path.is_file():
            raise KeyError(id)
        self._send_audio(path)

    def _send_audio(self, path: Path, filename: str | None = None):
        # Only Scribe's own page may play it: other sites can't embed it in theirs.
        if self.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
            return self._send_json({"error": "Request refused."}, HTTPStatus.FORBIDDEN)
        size = path.stat().st_size
        first, last, status = 0, size - 1, HTTPStatus.OK
        wanted = re.fullmatch(r"bytes=(\d*)-(\d*)", self.headers.get("Range", "").strip())
        if wanted and any(wanted.groups()):
            a, b = wanted.groups()
            if a:
                first, last = int(a), min(int(b), size - 1) if b else size - 1
            else:
                first = max(0, size - int(b))  # the last b bytes
            if first > last:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status = HTTPStatus.PARTIAL_CONTENT
        content_type = AUDIO_TYPES.get(path.suffix.lower()) or mimetypes.guess_type(path.name)[0]
        self.send_response(status)
        self.send_header("Content-Type", content_type or "application/octet-stream")
        self.send_header("Content-Length", str(last - first + 1))
        self.send_header("Accept-Ranges", "bytes")
        if filename:
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(filename, safe='')}")
        if status == HTTPStatus.PARTIAL_CONTENT:
            self.send_header("Content-Range", f"bytes {first}-{last}/{size}")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.end_headers()
        with path.open("rb") as handle:
            handle.seek(first)
            remaining = last - first + 1
            while remaining:
                chunk = handle.read(min(remaining, 1 << 20))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def _cancel_file(self, id, query):
        result = self.scribe.files.cancel(id)
        if result is None:
            raise UserError("That file isn't being transcribed.")
        self._send_json({"result": result})


def start_server(engine: Engine, store: SessionStore, files: FileJobs, host: str, port: int) -> ScribeServer:
    """Bind to ``port``, or the next free one, and serve on a background thread."""
    last_error: OSError | None = None
    for candidate in range(port, port + 20):
        try:
            server = ScribeServer((host, candidate), engine, store, files)
            break
        except OSError as exc:
            last_error = exc
    else:
        raise RuntimeError(f"No free port between {port} and {port + 19}: {last_error}")
    threading.Thread(target=server.serve_forever, name="http", daemon=True).start()
    return server
