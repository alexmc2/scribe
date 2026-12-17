"""The audiobook input and chunking contract, without optional model weights."""

import io
import math
import unittest
import wave
import zipfile
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

import numpy as np

from scribe.audiobooks import reading
from scribe.documents import MAX_TEXT, document, passages
from scribe.engine import UserError
from scribe.narrate import write_reading


class DocumentTest(unittest.TestCase):
    def test_text_and_markdown(self):
        text = "Été\n\nUn matin."
        for encoding in ("utf-8-sig", "utf-16"):
            self.assertEqual(document("Été.TXT", text.encode(encoding)), text)
        md = b"# Chapter one\n\n**Once** upon a [time](https://example.org)."
        self.assertEqual(document("novel.md", md), "Chapter one\n\nOnce upon a time.")

    def test_word_paragraphs_join_runs_without_including_deleted_text_or_attachments(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(
                "word/document.xml",
                """
                <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
                  <w:body><w:p><w:r><w:t>First </w:t></w:r><w:r><w:t>line.</w:t></w:r></w:p>
                  <w:p><w:delText>Removed</w:delText><w:r><w:t>Next.</w:t></w:r></w:p></w:body>
                </w:document>""",
            )
            archive.writestr("word/header1.xml", "Do not read.")
        self.assertEqual(document("chapter.docx", data.getvalue()), "First line.\n\nNext.")

    @patch("scribe.documents.subprocess.run")
    def test_pdf_line_wrapping_and_scan(self, run):
        run.return_value.stdout = b"The final\npage.\n\nEnd.\n"
        self.assertEqual(document("chapter.pdf", b"pdf"), "The final page.\n\nEnd.")
        run.return_value.stdout = b"\n\f"
        with self.assertRaisesRegex(UserError, "Scanned"):
            document("scan.pdf", b"pdf")

    def test_bad_inputs(self):
        for name, data in [
            ("x.txt", b"\x00x"),
            ("x.txt", b"\xff"),
            ("x.exe", b"data"),
            ("x.docx", b"broken"),
            ("empty.md", b" "),
        ]:
            with self.subTest(name=name), self.assertRaises(UserError):
                document(name, data)


class ReadingTest(unittest.TestCase):
    def test_soft_wraps_and_scene_dividers_are_not_read_aloud(self):
        text = "The last train rolled\ninto the station.\n\n* * *\n\nThe end."
        self.assertEqual(
            [part for part, _ in passages(text, "en")], ["The last train rolled into the station.", "The end."]
        )

    def test_chapter_keeps_words_in_order_and_pauses_between_paragraphs(self):
        text = "“Stop!” she called. " * 80 + "\n\n" + "a long sentence " * 400 + "ends here."
        chunks = passages(text, "en")
        self.assertTrue(all(0 < len(piece) <= 200 for piece, _ in chunks))
        self.assertEqual(" ".join(piece for piece, _ in chunks), " ".join(text.split()))
        self.assertEqual(chunks[0][0][-7:], "called.")
        self.assertGreater(max(pause for _, pause in chunks), chunks[0][1])
        self.assertEqual(chunks[-1][1], 0)

    def test_text_without_spaces_or_punctuation_still_advances(self):
        text = "漢字" * 501
        chunks = passages(text, "zh")
        self.assertTrue(all(0 < len(piece) <= 70 for piece, _ in chunks))
        self.assertEqual("".join(piece for piece, _ in chunks), text)

    def test_preview_includes_a_heading_and_opening_and_preserves_tuning(self):
        job = reading({"text": "One\n\nFirst sentence.\n\nMore.", "preview": True, "settings": {"temperature": 0.65}})
        self.assertEqual([text for text, _ in job["passages"]], ["One", "First sentence.", "More."])
        self.assertEqual((job["model"], job["language"]), ("v3", "en"))
        self.assertEqual(
            job["settings"],
            {
                "cfg_weight": 0.3,
                "exaggeration": 0.5,
                "temperature": 0.65,
                "repetition_penalty": 1.2,
                "min_p": 0.05,
                "top_p": 1.0,
            },
        )

    def test_preview_uses_audio_time_and_finishes_the_passage(self):
        for preview, count, expected in [(True, 9, 6), (True, 2, 2), (False, 9, 9)]:
            with self.subTest(preview=preview, count=count):
                job = reading({"text": "One.\n" * count, "preview": preview})
                model = Mock(sr=1000)
                model.generate.return_value.numpy.return_value = np.full(5100, 0.25)
                with wave.open(io.BytesIO(), "wb") as out, redirect_stdout(io.StringIO()):
                    write_reading(model, job, out)
                    self.assertGreater(out.getnframes(), expected * 5000)
                self.assertEqual(model.generate.call_count, expected)

    def test_reject_invalid_jobs_before_invoking_the_model(self):
        for bad in [
            {"language": "zz"},
            {"model": "../file"},
            {"preview": 1},
            {"text": " "},
            {"text": "a" * (MAX_TEXT + 1)},
            {"settings": {"temperature": 0}},
            {"settings": {"min_p": math.nan}},
            {"settings": {"cfg_weight": True}},
            {"settings": {"audio_prompt_path": "/file"}},
        ]:
            with self.subTest(fields=bad.keys()), self.assertRaises(UserError):
                reading({"text": "Once.", **bad})
