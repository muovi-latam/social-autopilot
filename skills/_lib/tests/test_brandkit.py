import os
import tempfile
import unittest

import _paths  # noqa: F401
from brandkit import RULE_KEYS, BrandKitError, language_for, load_brand, parse_yaml


class ParseYaml(unittest.TestCase):
    def test_subset(self):
        text = """
# comment
name: Test   # trailing comment
count: 3
ratio: 1.5
on: true
nothing: null
list:
  - a
  - 'b # not a comment'
flow: [x, 'y, z', 3]
map: {top: 120, colour: '#fff'}
items:
  - id: one
    level: FAIL
  - id: two
regex: '(?i)\\bguarantee\\b'
dq: "tab\\tend"
same_indent:
- p
- q
"""
        d = parse_yaml(text)
        self.assertEqual(d["name"], "Test")
        self.assertEqual(d["count"], 3)
        self.assertEqual(d["ratio"], 1.5)
        self.assertIs(d["on"], True)
        self.assertIsNone(d["nothing"])
        self.assertEqual(d["list"], ["a", "b # not a comment"])
        self.assertEqual(d["flow"], ["x", "y, z", 3])
        self.assertEqual(d["map"], {"top": 120, "colour": "#fff"})
        self.assertEqual(d["items"], [{"id": "one", "level": "FAIL"}, {"id": "two"}])
        self.assertEqual(d["regex"], r"(?i)\bguarantee\b")
        self.assertEqual(d["dq"], "tab\tend")
        self.assertEqual(d["same_indent"], ["p", "q"])

    def test_tabs_rejected(self):
        with self.assertRaises(BrandKitError):
            parse_yaml("a:\n\t- b\n")

    def test_example_brand_loads_with_schema_defaults(self):
        b = load_brand(_paths.EXAMPLE_BRAND)
        self.assertEqual(b["id"], "example")
        r = b["rules"]
        self.assertEqual(sorted(r), sorted(RULE_KEYS))
        self.assertIn("cheapest", r["banned_words"])
        self.assertTrue(all(c["flags"] == "i" for c in r["banned_claims"]))  # zod default
        self.assertEqual({d["when"] for d in r["required_disclosures"]}, {"ai_image", "sponsored"})
        self.assertEqual(r["contact_data"]["url"], "allowlist")
        self.assertIn("acmeplumbing.example", r["contact_data"]["allowed_domains"])
        self.assertTrue(all("topic" in t and "keywords" in t for t in r["off_limits_topics"]))
        self.assertTrue(r["never_mention"])
        self.assertEqual({a["id"] for a in b["audiences"]}, {"homeowners", "property-managers"})
        self.assertTrue(b["templates"])
        self.assertTrue(b["voice_path"].endswith("voice.md"))
        self.assertEqual(language_for(b, "linkedin"), "en")

    def test_language_follows_the_platform_audience(self):
        b = load_brand(_paths.OPEN_BRAND)
        self.assertEqual(language_for(b, "tiktok"), "es")
        self.assertEqual(language_for(b, "linkedin"), "en")
        self.assertEqual(language_for(b, "youtube"), "es")  # no audience there: the first one

    def _brand(self, d, rules="banned_words: [a]\n", audiences=None):
        with open(os.path.join(d, "voice.md"), "w") as fh:
            fh.write("# voice\n")
        with open(os.path.join(d, "rules.yaml"), "w") as fh:
            fh.write(rules)
        with open(os.path.join(d, "audiences.yaml"), "w") as fh:
            fh.write(audiences or "audiences:\n  - id: all\n    description: d\n"
                                  "    platforms: [x]\n    language: en\n")
        os.makedirs(os.path.join(d, "templates"), exist_ok=True)
        with open(os.path.join(_paths.OPEN_BRAND, "templates", "plain.json")) as src, \
                open(os.path.join(d, "templates", "plain.json"), "w") as dst:
            dst.write(src.read())

    def test_minimal_brand_gets_defaults(self):
        with tempfile.TemporaryDirectory() as d:
            self._brand(d)
            r = load_brand(d)["rules"]
            self.assertEqual(r["contact_data"], {"phone": "forbid", "email": "forbid", "url": "forbid",
                                                 "allowed_domains": []})
            self.assertEqual(r["never_mention"], [])

    def test_invalid_rules_are_reported_together(self):
        bad = ("banned_word: [typo]\n"
               "banned_claims:\n  - id: x\n    pattern: 'y'\n    flags: g\n    message: m\n"
               "required_disclosures:\n  - when: ai_media\n    text: AI\n"
               "contact_data:\n  url: allowlist\n"
               "off_limits_topics:\n  - keywords: [a]\n")
        with tempfile.TemporaryDirectory() as d:
            self._brand(d, rules=bad)
            with self.assertRaises(BrandKitError) as ctx:
                load_brand(d)
            msg = str(ctx.exception)
            for needle in ("banned_word): unknown key", "flags", "required_disclosures.0",
                           "allowed_domains", "off_limits_topics.0"):
                self.assertIn(needle, msg)

    def test_invalid_audience_platform(self):
        aud = "audiences:\n  - id: all\n    description: d\n    platforms: [myspace]\n    language: en\n"
        with tempfile.TemporaryDirectory() as d:
            self._brand(d, audiences=aud)
            with self.assertRaises(BrandKitError):
                load_brand(d)

    def test_missing_folder(self):
        with self.assertRaises(BrandKitError):
            load_brand("/nonexistent/brand/folder")


if __name__ == "__main__":
    unittest.main()
