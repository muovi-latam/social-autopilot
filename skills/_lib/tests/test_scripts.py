import json
import os
import tempfile
import unittest

import _paths  # noqa: F401
import beats
import detect
import hookscore
import humanize
import swipe

LEX = humanize.load_lexicon()


class HookScore(unittest.TestCase):
    def test_greeting_and_preamble_are_weak(self):
        _, overall, verdict, flags = hookscore.run("Hi guys, in this video I want to talk about bikes")
        self.assertEqual(verdict, "WEAK")
        self.assertGreaterEqual(len(flags), 2)

    def test_concrete_imperative_is_strong(self):
        _, overall, verdict, _ = hookscore.run("Don't oil a dirty chain. Clean it first, it takes two minutes.")
        self.assertEqual(verdict, "STRONG")

    def test_spanish(self):
        _, overall, _, _ = hookscore.run("Nunca pagues 300 dólares sin pedir el presupuesto por escrito.")
        self.assertGreaterEqual(overall, 70)

    def test_brand_terms_add_specificity(self):
        line = "Nobody tells you that brakes wear faster in the rain."
        base = hookscore.run(line)[0]["SPECIFICITY"][0]
        boosted = hookscore.run(line, frozenset({"brakes"}))[0]["SPECIFICITY"][0]
        self.assertGreater(boosted, base)


class Beats(unittest.TestCase):
    SCRIPT = ("Squeaky brakes after rain? Wipe the rim first.\nNew pads cost less than a crash.\n"
              "So next time it squeaks, wipe the rim.\n")

    def test_timing_and_loop(self):
        a = beats.analyse(self.SCRIPT, platform="youtube")
        self.assertEqual(len(a["beats"]), 3)
        self.assertTrue(any(n.startswith("Loops") for n in a["notes"]))
        self.assertFalse(a["over_max"])

    def test_over_platform_max(self):
        long = "\n".join(["one two three four five six seven eight nine ten"] * 30)
        a = beats.analyse(long, wpm=165, platform="facebook")
        self.assertGreater(a["total_seconds"], 90)
        self.assertTrue(a["over_max"])

    def test_unknown_platform(self):
        with self.assertRaises(ValueError):
            beats.analyse(self.SCRIPT, platform="linkedin")


class Humanize(unittest.TestCase):
    def test_english_cleanup_and_protection(self):
        text = ("In today's fast-paced world, we leverage tools \u2014 see https://a.example/leverage "
                "and #leverage {{fact}}.\u200b")
        out, report = humanize.humanize(text, LEX, "en")
        self.assertNotIn("\u200b", out)
        self.assertNotIn("\u2014", out)
        self.assertIn("https://a.example/leverage", out)
        self.assertIn("#leverage", out)
        self.assertIn("{{fact}}", out)
        self.assertTrue(out.startswith("Today"))
        self.assertTrue(report["lexical"])

    def test_language_filter(self):
        out, _ = humanize.humanize("En la era digital todo cambia.", LEX, "en")
        self.assertIn("era digital", out)
        out, _ = humanize.humanize("En la era digital todo cambia.", LEX, "es")
        self.assertNotIn("era digital", out)

    def test_structures_flagged_not_rewritten(self):
        text = "It's not just a tune-up, it's a promise."
        out, report = humanize.humanize(text, LEX, "en")
        self.assertIn("not just", out)
        self.assertTrue(any(s["id"] == "not-just" for s in report["structures"]))

    def test_keep_typography(self):
        out, _ = humanize.humanize("Ride \u2014 then rest.", LEX, "en", keep_typography=True)
        self.assertIn("\u2014", out)


class Detect(unittest.TestCase):
    def test_stock_copy_scores_lower_than_plain(self):
        stock = ("In today's fast-paced world, we leverage cutting-edge solutions to seamlessly elevate "
                 "your journey. Moreover, our robust and innovative team delivers a holistic experience. "
                 "Furthermore, we utilize state-of-the-art tools. Ultimately, it's a game-changer for everyone.")
        plain = ("Your brakes squeak after rain? Wipe the rim. Then look at the pads: if the groove is gone, "
                 "they're done. We swap pads in 20 minutes on Tuesdays. Last March we fixed 41 bikes in one "
                 "afternoon. Bring yours.")
        s1 = detect.run(stock, LEX, "en")[1]
        s2 = detect.run(plain, LEX, "en")[1]
        self.assertGreater(s2, s1 + 20)

    def test_brand_avoid_words_lower_voice(self):
        text = ("We utilize our shop to leverage synergy for you. " * 6).strip()
        with_avoid = detect.run(text, LEX, "en", avoid=["utilize", "leverage", "synergy"])[0]["VOICE"][0]
        without = detect.run(text, LEX, "en")[0]["VOICE"][0]
        self.assertLess(with_avoid, without)


class Swipe(unittest.TestCase):
    def test_ranks_by_multiple_and_writes_only_with_out(self):
        rows = [
            {"account": "a", "median": 500, "views": 5000, "hook": "Nobody tells you that chains rust"},
            {"account": "a", "median": 500, "views": 400, "hook": "Hi guys today"},
            {"account": "b", "median": 3000, "views": 12000, "hook": "Don't buy a new bike yet"},
        ]
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "rows.json")
            with open(src, "w", encoding="utf-8") as fh:
                json.dump(rows, fh)
            a = swipe.analyse(swipe.read_any(src), swipe.load_formulas())
            self.assertEqual(a["posts"][0]["multiple"], 10.0)
            self.assertEqual(a["posts"][0]["formula"], "Nobody tells you")
            md = swipe.to_markdown(a)
            self.assertNotIn("chains rust", md)  # pattern file never carries third-party text
            self.assertEqual(os.listdir(d), ["rows.json"])


if __name__ == "__main__":
    unittest.main()
