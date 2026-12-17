import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from scribe.app import parse_args
from scribe.engine import Engine
from scribe.events import EventBus
from scribe.sessions import SessionStore
from scribe.settings import Settings


class StartupTest(unittest.TestCase):
    def test_live_recording_is_opt_in(self):
        for args in ([], ["--no-autostart"], ["--no-web"], ["--title", "Planning"], ["--open", "tab"]):
            with self.subTest(args=args):
                self.assertFalse(parse_args(args).autostart)
        self.assertTrue(parse_args(["--autostart"]).autostart)

    def test_opening_a_file_never_starts_the_microphone(self):
        self.assertFalse(parse_args(["--autostart", "interview.wav"]).autostart)

    def test_title_waits_for_the_first_manual_start(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            settings = Settings(root / "settings.json")
            settings.update(microphone="test")
            engine = Engine(Mock(model_name="test"), SessionStore(root), EventBus(), settings, title="Planning")
            self.assertFalse(engine.autostart)
            with patch.object(engine, "_begin_capture"):
                self.assertEqual(engine._start()["title"], "Planning")
                self.assertEqual(engine._start()["title"], "")


if __name__ == "__main__":
    unittest.main()
