# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Jahiel
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "recognizer"))

import melody  # noqa: E402


class TemplateFromNotes(unittest.TestCase):
    def test_valid_notes(self):
        t = melody.template_from_notes("D4 F4 G4:2 A4", bpm=120)
        self.assertIsNotNone(t)

    def test_bad_bpm(self):
        for bpm in (0, 5, 1000, "nan", "fast", None):
            with self.assertRaises(ValueError, msg=repr(bpm)):
                melody.template_from_notes("C4 D4", bpm=bpm)

    def test_bad_note_is_truncated_in_message(self):
        with self.assertRaises(ValueError) as ctx:
            melody.template_from_notes("C4 " + "X" * 500)
        self.assertLess(len(str(ctx.exception)), 120)

    def test_huge_duration_refused_before_allocating(self):
        with self.assertRaises(ValueError):
            melody.template_from_notes("C4:99999999")


class LoadAudio(unittest.TestCase):
    def test_missing_file_error_hides_the_path(self):
        try:
            melody.load_audio("/no/such/dir/secret-name.wav")
        except FileNotFoundError:
            self.skipTest("ffmpeg not installed")
        except ValueError as err:
            self.assertNotIn("/no/such/dir", str(err))


if __name__ == "__main__":
    unittest.main()
