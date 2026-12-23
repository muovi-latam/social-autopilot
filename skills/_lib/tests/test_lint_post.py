import contextlib
import io
import os
import tempfile
import unittest

import _paths  # noqa: F401
from brandkit import load_brand
from lint_post import analyse, contact_violations, main, x_weighted_length

BRAND = load_brand(_paths.EXAMPLE_BRAND)  # the skeleton's Acme Plumbing
OPEN = load_brand(_paths.OPEN_BRAND)  # tests/fixtures/open-brand
GOOD = ("Slow drain in the bathroom? It's usually hair caught near the stopper.\n\n"
        "Pull the stopper and clean it before reaching for chemicals. Still slow? Book a visit.\n\n"
        "#plumbingtips")


def statuses(result, name):
    return [c["status"] for c in result["checks"] if c["check"] == name]


def lint(text, platform, fmt=None, brand=BRAND, conditions=(), premium=False):
    return analyse(text, platform, brand, fmt, set(conditions), premium)


class PlatformPassFail(unittest.TestCase):
    def test_good_post_passes_everywhere(self):
        for platform, fmt in [("instagram", None), ("facebook", None), ("x", None),
                              ("linkedin", None), ("tiktok", None), ("youtube", "description")]:
            with self.subTest(platform=platform):
                r = lint(GOOD, platform, fmt)
                self.assertNotEqual(r["verdict"], "FIX", r["checks"])

    def test_instagram_caption_over_2200_fails(self):
        r = lint("A" * 2201, "instagram", brand=None)
        self.assertIn("FAIL", statuses(r, "LENGTH"))

    def test_instagram_hashtags_over_30_fail_over_5_warn(self):
        tags = " ".join(f"#t{i}" for i in range(31))
        self.assertIn("FAIL", statuses(lint("Line one.\n\n" + tags, "instagram", brand=None), "HASHTAGS"))
        six = " ".join(f"#t{i}" for i in range(6))
        r = lint("Line one.\n\n" + six, "instagram", brand=None)
        self.assertEqual(statuses(r, "HASHTAGS"), ["WARN"])
        self.assertNotEqual(r["verdict"], "FIX")

    def test_instagram_mentions_over_20_fail(self):
        mentions = " ".join(f"@user{i}" for i in range(21))
        self.assertIn("FAIL", statuses(lint("Hi there.\n" + mentions, "instagram", brand=None), "MENTIONS"))

    def test_instagram_link_warns_not_clickable(self):
        r = lint("Our guide: https://acmeplumbing.example/drains", "instagram")
        self.assertEqual(statuses(r, "LINKS"), ["WARN"])

    def test_first_line_hashtag_fails(self):
        self.assertIn("FAIL", statuses(lint("#pipes are great", "instagram", brand=None), "FIRST LINE"))

    def test_facebook_unverified_limit_only_warns(self):
        r = lint("word " * 13000, "facebook", brand=None)
        self.assertEqual(statuses(r, "LENGTH"), ["WARN"])

    def test_x_post_over_280_fails_and_premium_passes(self):
        text = "a" * 281
        self.assertIn("FAIL", statuses(lint(text, "x", brand=None), "LENGTH"))
        self.assertEqual(statuses(lint(text, "x", brand=None, premium=True), "LENGTH"), ["PASS"])

    def test_x_weighted_count(self):
        self.assertEqual(x_weighted_length("hi https://example.com/a/very/long/path"), 3 + 23)
        self.assertEqual(x_weighted_length("😀"), 2)
        self.assertEqual(x_weighted_length("日本"), 4)
        self.assertIn("FAIL", statuses(lint("日" * 141, "x", brand=None), "LENGTH"))

    def test_x_thread_checks_each_part(self):
        thread = "First post, short.\n---\n" + "b" * 290 + "\n---\nThird."
        r = lint(thread, "x", "thread", brand=None)
        self.assertEqual(r["parts"], 3)
        self.assertEqual(statuses(r, "LENGTH"), ["PASS", "FAIL", "PASS"])

    def test_linkedin_post_and_article(self):
        self.assertIn("FAIL", statuses(lint("x" * 3001, "linkedin", brand=None), "LENGTH"))
        self.assertEqual(statuses(lint("x" * 3001, "linkedin", "article", brand=None), "LENGTH"), ["PASS"])

    def test_tiktok_counts_utf16(self):
        self.assertEqual(statuses(lint("😀" * 1100, "tiktok", brand=None), "LENGTH"), ["PASS"])
        self.assertIn("FAIL", statuses(lint("😀" * 1101, "tiktok", brand=None), "LENGTH"))
        self.assertIn("FAIL", statuses(lint("t" * 91, "tiktok", "photo_title", brand=None), "LENGTH"))

    def test_youtube_title_and_description(self):
        self.assertIn("FAIL", statuses(lint("T" * 101, "youtube", "title", brand=None), "LENGTH"))
        self.assertEqual(statuses(lint("T" * 100, "youtube", "title", brand=None), "LENGTH"), ["PASS"])
        self.assertIn("FAIL", statuses(lint("d" * 5001, "youtube", "description", brand=None), "LENGTH"))

    def test_youtube_community_post_has_no_documented_limit(self):
        r = lint("x" * 9000, "youtube", "community_post", brand=None)
        self.assertEqual(statuses(r, "LENGTH"), ["PASS"])

    def test_unknown_platform_or_format(self):
        with self.assertRaises(ValueError):
            lint("x", "myspace")
        with self.assertRaises(ValueError):
            lint("x", "x", "article")


class GenericChecks(unittest.TestCase):
    def test_placeholder_fails(self):
        self.assertIn("FAIL", statuses(lint("A visit costs {{price}}.", "instagram"), "PLACEHOLDERS"))

    def test_invisible_fails(self):
        self.assertIn("FAIL", statuses(lint("Drains\u200b first.", "instagram"), "INVISIBLE"))

    def test_empty_fails(self):
        self.assertEqual(lint("   ", "x", brand=None)["verdict"], "FIX")


class BrandRules(unittest.TestCase):
    """The example brand's rules.yaml, field by field (schema: packages/core/src/brandKit/schemas.ts)."""

    def test_banned_words_whole_word_only(self):
        self.assertIn("FAIL", statuses(lint("The cheapest plumber in town.", "instagram"), "BANNED WORD"))
        self.assertIn("FAIL", statuses(lint("A NIGHTMARE leak.", "x"), "BANNED WORD"))
        self.assertEqual(statuses(lint("Disasters happen to old pipes.", "x"), "BANNED WORD"), [])

    def test_banned_claims_regex(self):
        r = lint("Every repair is fully guaranteed.", "linkedin")
        self.assertIn("FAIL", statuses(r, "BANNED CLAIM"))
        self.assertIn("absolute-guarantee", " ".join(c["detail"] for c in r["checks"]))
        self.assertIn("FAIL", statuses(lint("We arrive within 30 minutes.", "facebook"), "BANNED CLAIM"))
        self.assertEqual(statuses(lint("Guaranteed parts, honest prices.", "facebook"), "BANNED CLAIM"), [])

    def test_banned_claim_flags(self):
        self.assertIn("FAIL", statuses(lint("Check is FREE today.", "x", brand=OPEN), "BANNED CLAIM"))
        self.assertEqual(statuses(lint("Check is free today.", "x", brand=OPEN), "BANNED CLAIM"), [])

    def test_never_mention_in_text_hashtag_and_mention(self):
        for text in ("Better than Globex Pipes.", "Not #GlobexPipes", "Thanks @initech_drains"):
            with self.subTest(text=text):
                self.assertIn("FAIL", statuses(lint(text, "x"), "NEVER MENTION"))

    def test_off_limits_topic_keywords(self):
        self.assertEqual(statuses(lint("Vote in the election.", "x"), "OFF-LIMITS TOPIC"), ["FAIL"])
        self.assertEqual(statuses(lint("Smell a gas leak repair job?", "x"), "OFF-LIMITS TOPIC"), ["FAIL"])
        self.assertEqual(statuses(lint("Politics aside, fix the tap.", "x"), "OFF-LIMITS TOPIC"), [])

    def test_required_disclosure_by_condition(self):
        r = lint("New poster for the shop.", "instagram", conditions={"ai_image"})
        self.assertIn("FAIL", statuses(r, "DISCLOSURE"))
        r = lint("New poster. Image generated with AI", "instagram", conditions={"ai_image"})
        self.assertEqual(statuses(r, "DISCLOSURE"), ["PASS"])
        self.assertIn("FAIL", statuses(lint("Spring check-up.", "facebook", conditions={"sponsored"}), "DISCLOSURE"))
        self.assertEqual(statuses(lint("Spring check-up. #ad", "facebook", conditions={"sponsored"}),
                                  "DISCLOSURE"), ["PASS"])
        self.assertEqual(statuses(lint("New poster.", "instagram"), "DISCLOSURE"), [])

    def test_condition_without_disclosure_warns(self):
        r = lint("Voice-over draft.", "youtube", "description", conditions={"ai_video"})
        self.assertEqual(statuses(r, "DISCLOSURE"), ["WARN"])

    def test_contact_data_forbidden(self):
        for text in ("Call +1 555 010 4477 today", "Mail desk@acmeplumbing.example",
                     "Chat https://wa.me/15550104477", "See globexpipes.com"):
            with self.subTest(text=text):
                self.assertIn("FAIL", statuses(lint(text, "facebook"), "CONTACT DATA"))

    def test_url_allowlist(self):
        self.assertEqual(statuses(lint("Guide: https://www.acmeplumbing.example/x", "facebook"),
                                  "CONTACT DATA"), ["PASS"])
        self.assertEqual(statuses(lint("Guide: https://help.acmeplumbing.example/x", "facebook"),
                                  "CONTACT DATA"), ["PASS"])
        self.assertIn("FAIL", statuses(lint("Guide: https://other.example/x", "facebook"), "CONTACT DATA"))

    def test_allow_and_email_allowlist(self):
        self.assertEqual(statuses(lint("Call +1 555 010 4477, see https://any.example", "x", brand=OPEN),
                                  "CONTACT DATA"), ["PASS"])
        self.assertEqual(statuses(lint("Mail hi@open.example", "x", brand=OPEN), "CONTACT DATA"), ["PASS"])
        self.assertIn("FAIL", statuses(lint("Mail hi@other.example", "x", brand=OPEN), "CONTACT DATA"))

    def test_price_and_year_range_are_not_phones(self):
        r = lint("A visit is $45.00 this week, 1,250 homes served since 2019-2026.", "facebook")
        self.assertEqual(statuses(r, "CONTACT DATA"), ["PASS"])

    def test_contact_violations_direct(self):
        policy = {"phone": "forbid", "email": "forbid", "url": "forbid", "allowed_domains": []}
        kinds = [k for k, _ in contact_violations("a@b.co, www.x.com, 0800 123 4567", policy)]
        self.assertEqual(kinds, ["e-mail", "link", "phone"])

    def test_own_handle_is_not_third_party(self):
        r = analyse("Follow @acmeplumbing", "x", BRAND, own_handles=["@acmeplumbing"])
        self.assertEqual(statuses(r, "THIRD-PARTY MENTIONS"), [])
        self.assertEqual(statuses(lint("Thanks @someone", "x"), "THIRD-PARTY MENTIONS"), ["WARN"])

    def test_no_brand_warns(self):
        self.assertEqual(statuses(lint(GOOD, "x", brand=None), "BRAND RULES"), ["WARN"])


class Cli(unittest.TestCase):
    def run_cli(self, text, *args):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "post.txt")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(text)
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                code = main(list(args) + [p])
            return code, out.getvalue()

    def test_exit_codes(self):
        self.assertEqual(self.run_cli(GOOD, "--platform", "instagram", "--brand", _paths.EXAMPLE_BRAND)[0], 0)
        self.assertEqual(self.run_cli("Always guaranteed!", "--platform", "x",
                                      "--brand", _paths.EXAMPLE_BRAND)[0], 1)
        self.assertEqual(self.run_cli("New poster.", "--platform", "x", "--ai-image",
                                      "--brand", _paths.EXAMPLE_BRAND)[0], 1)
        self.assertEqual(self.run_cli(GOOD, "--platform", "nowhere")[0], 2)

    def test_fix_writes_only_with_out(self):
        with tempfile.TemporaryDirectory() as d:
            src, dst = os.path.join(d, "in.txt"), os.path.join(d, "out.txt")
            with open(src, "w", encoding="utf-8") as fh:
                fh.write("Drains\u200b\u00a0first.")
            with contextlib.redirect_stdout(io.StringIO()):
                main(["--platform", "x", "--fix", "-o", dst, src])
            with open(dst, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "Drains first.\n")
            self.assertEqual(sorted(os.listdir(d)), ["in.txt", "out.txt"])


if __name__ == "__main__":
    unittest.main()
