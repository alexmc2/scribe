"""Read a chapter without saving its source, then divide it for Chatterbox."""

from __future__ import annotations

import io
import re
import subprocess
import zipfile
import zlib
from pathlib import Path
from xml.etree import ElementTree

from .engine import UserError

MAX_DOCUMENT = 10 * 1024 * 1024
MAX_TEXT = 100_000


def _docx(data: bytes) -> str:
    # Read only the document body. Never extract attachments or follow links.
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            info = archive.getinfo("word/document.xml")
            if info.file_size > MAX_DOCUMENT:
                raise UserError("That Word document is too large. Try one chapter at a time.")
            body = ElementTree.fromstring(archive.read(info))
    except (KeyError, RuntimeError, ValueError, OSError, zipfile.BadZipFile, zlib.error, ElementTree.ParseError):
        raise UserError("Couldn’t read this Word document. Try saving it as plain text.") from None
    ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    paragraphs = []
    for paragraph in body.iter(ns + "p"):
        words = []
        for part in paragraph.iter():
            if part.tag == ns + "t":
                words.append(part.text or "")
            elif part.tag in (ns + "tab", ns + "br"):
                words.append(" ")
        paragraphs.append("".join(words))
    return "\n\n".join(paragraphs)


def _pdf(data: bytes) -> str:
    try:
        result = subprocess.run(
            ["pdftotext", "-nopgbrk", "-enc", "UTF-8", "-", "-"],
            input=data,
            capture_output=True,
            check=True,
            timeout=20,
        )
    except FileNotFoundError:
        raise UserError("PDF import needs poppler-utils. You can also paste the text.") from None
    except subprocess.SubprocessError:
        raise UserError("Couldn’t read this PDF. Try an unlocked copy or paste the text.") from None
    text = result.stdout.decode("utf-8", errors="replace")
    if not text.strip():
        raise UserError("No text found. Scanned pages need text recognition before import.")
    # PDF lines wrap at the page margin, not necessarily at a pause.
    return re.sub(r"(?<!\n)\n(?!\n)", " ", text)


def chapter(text: object) -> str:
    if not isinstance(text, str) or not any(c.isalnum() for c in text):
        raise UserError("Add some text to read.")
    if len(text) > MAX_TEXT:
        raise UserError("Use up to 100,000 characters at a time. Try splitting the book into chapters.")
    if "\x00" in text or re.search(r"[\ud800-\udfff]", text):
        raise UserError("That doesn’t look like plain text. Try saving it as UTF-8.")
    return text.strip()


def document(name: str, data: bytes) -> str:
    suffix = Path(name).suffix.lower()
    if suffix == ".docx":
        return chapter(_docx(data))
    if suffix == ".pdf":
        return chapter(_pdf(data))
    if suffix not in (".txt", ".md", ".markdown"):
        raise UserError("Choose a TXT, Markdown, DOCX or PDF file.")
    try:
        text = data.decode("utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
    except UnicodeError:
        raise UserError("Couldn’t read that text. Try saving it as UTF-8.") from None
    if suffix != ".txt":
        text = re.sub(r"(?m)^ {0,3}(?:#{1,6}|>|[-*+])\s+", "", text)
        text = re.sub(r"!?\[([^\[\]\n]*)\]\([^()\n]*\)", r"\1", text)
        text = text.replace("**", "").replace("__", "").replace("`", "")
    return chapter(text)


_END = re.compile(r"""(?:[.!?…؟]+["'’”»)]*(?=\s)|[。！？]+[」』”]*)""")
_ABBREVIATION = re.compile(r"\b(?:Mr|Mrs|Ms|Dr|Prof|St|[A-Z])\.$")


def passages(text: str, language: str) -> list[tuple[str, float]]:
    """Short readings and the silence after each. Prefer complete sentences,
    then clauses, then words, always advancing even for unbroken text.
    """
    limit = 70 if language in ("zh", "ja") else 200
    parts = []
    # A wrapped line in the middle of a sentence shouldn't sound like the
    # end of a paragraph. Preserve blank lines and standalone headings.
    text = re.sub(r"(?<=[\w,])\r?\n(?=[a-z])", " ", text)
    for line in text.splitlines():
        if not any(c.isalnum() for c in line):
            continue  # blank line or a scene divider such as * * *
        line = " ".join(line.split())
        while len(line) > limit:
            window = line[: limit + 1]
            ends = [
                m.end()
                for m in _END.finditer(window)
                if m.end() <= limit and not _ABBREVIATION.search(window[: m.end()])
            ]
            if ends:
                cut, pause = ends[-1], 0.18
            else:
                cut = max(window.rfind(c, limit // 2, limit) for c in ",;:，、—") + 1
                cut = cut or window.rfind(" ")
                if cut < 1:
                    cut = limit
                pause = 0.08
            parts.append((line[:cut].strip(), pause))
            line = line[cut:].lstrip()
        if line:
            parts.append((line, 0.42))
    if parts:
        parts[-1] = (parts[-1][0], 0.0)
    return parts
