"""Pack-level checks: every SKILL.md has valid frontmatter, every reference
resolves, every JSON file parses, and no private-company content leaked in."""

import glob
import json
import os
import re
import unittest

import _paths

NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
# Terms that must never appear in this public pack, stored reversed so this file
# does not match the repository's own grep check.
FORBIDDEN_REVERSED = ["ivoum", "aluc\u00edrtam", "alucirtam", "koaicyh", "noitulosemoh", "xifanaugi", "srevloz"]
FORBIDDEN = [t[::-1] for t in FORBIDDEN_REVERSED]


def skill_dirs():
    return sorted(d for d in glob.glob(os.path.join(_paths.SKILLS, "*"))
                  if os.path.isdir(d) and not os.path.basename(d).startswith("_"))


def frontmatter(path):
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if not m:
        return None, text
    fields, key, buf = {}, None, []
    for line in m.group(1).splitlines():
        top = re.match(r"^([a-z_-]+):\s*(.*)$", line)
        if top:
            if key:
                fields[key] = " ".join(buf).strip()
            key, rest = top.group(1), top.group(2).strip()
            buf = [] if rest in (">-", ">", "|", "|-") else [rest]
        elif key and line.startswith("  "):
            buf.append(line.strip())
        elif line.strip():
            raise ValueError(f"{path}: unexpected frontmatter line {line!r}")
    if key:
        fields[key] = " ".join(buf).strip()
    return fields, text[m.end():]


class SkillFiles(unittest.TestCase):
    def test_every_skill_has_valid_frontmatter(self):
        dirs = skill_dirs()
        self.assertGreaterEqual(len(dirs), 40)
        for d in dirs:
            with self.subTest(skill=os.path.basename(d)):
                path = os.path.join(d, "SKILL.md")
                self.assertTrue(os.path.isfile(path), "missing SKILL.md")
                fields, body = frontmatter(path)
                self.assertIsNotNone(fields, "no frontmatter block")
                self.assertEqual(fields.get("name"), os.path.basename(d))
                self.assertRegex(fields["name"], NAME_RE)
                self.assertLessEqual(len(fields["name"]), 64)
                desc = fields.get("description", "")
                self.assertTrue(desc, "empty description")
                self.assertLessEqual(len(desc), 1024)
                self.assertIn("Use when", desc, "description needs trigger phrases")
                self.assertNotRegex(desc, r"[<>]")
                n = body.count("\n")
                self.assertLess(n, 160, f"{n} lines: keep skills focused")

    def test_every_skill_points_to_the_shared_rules(self):
        for d in skill_dirs():
            with self.subTest(skill=os.path.basename(d)):
                with open(os.path.join(d, "SKILL.md"), encoding="utf-8") as fh:
                    self.assertIn("../_shared/RULES.md", fh.read())

    def test_relative_references_resolve(self):
        for d in skill_dirs() + [os.path.join(_paths.SKILLS, "_shared")]:
            for md in glob.glob(os.path.join(d, "*.md")):
                with open(md, encoding="utf-8") as fh:
                    text = fh.read()
                for ref in re.findall(r"(\.\./_(?:lib|shared)/[\w./-]+?)(?=[`)\s,;:]|$)", text):
                    ref = ref.rstrip(".")
                    with self.subTest(file=md, ref=ref):
                        self.assertTrue(os.path.exists(os.path.normpath(os.path.join(d, ref))), ref)

    def test_named_skills_exist(self):
        names = {os.path.basename(d) for d in skill_dirs()}
        prefixes = ("social-", "instagram-", "facebook-", "x-", "linkedin-", "tiktok-", "youtube-")
        files = [os.path.join(d, "SKILL.md") for d in skill_dirs()]
        files += glob.glob(os.path.join(_paths.SKILLS, "_shared", "*.md"))
        files.append(os.path.join(_paths.SKILLS, "README.md"))
        for path in files:
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            for ref in re.findall(r"`([a-z]+-[a-z-]+)`", text):
                if ref.startswith(prefixes) and not ref.endswith("-"):
                    with self.subTest(file=path, ref=ref):
                        self.assertIn(ref, names)


class DataFiles(unittest.TestCase):
    def test_all_json_parses(self):
        files = glob.glob(os.path.join(_paths.SKILLS, "**", "*.json"), recursive=True)
        files += glob.glob(os.path.join(_paths.REPO, "brands", "**", "*.json"), recursive=True)
        self.assertTrue(files)
        for p in files:
            with self.subTest(file=p), open(p, encoding="utf-8") as fh:
                json.load(fh)

    def test_platform_limits_carry_provenance(self):
        with open(os.path.join(_paths.LIB, "platforms.json"), encoding="utf-8") as fh:
            data = json.load(fh)
        for pname, p in data["platforms"].items():
            groups = list(p["formats"].items()) + [("media", p["media"])]
            for gname, group in groups:
                for key, entry in group.items():
                    with self.subTest(limit=f"{pname}.{gname}.{key}"):
                        self.assertIn("value", entry)
                        self.assertEqual(entry["checked"], "2026-12-23")
                        self.assertIsInstance(entry["verified"], bool)
                        if entry["verified"]:
                            self.assertTrue(str(entry.get("source_url", "")).startswith("https://"))
                        else:
                            self.assertTrue(entry.get("note"), "unverified values must say why")

    def test_hook_patterns_compile(self):
        with open(os.path.join(_paths.LIB, "hooks.json"), encoding="utf-8") as fh:
            data = json.load(fh)
        ids = {h["id"] for h in data["hooks"]}
        self.assertEqual(set(data["classify_order"]), ids)
        for h in data["hooks"]:
            re.compile(h["match"])


class NoPrivateContent(unittest.TestCase):
    def test_no_forbidden_terms(self):
        roots = [_paths.SKILLS, os.path.join(_paths.REPO, "brands")]
        for root in roots:
            for dirpath, _, filenames in os.walk(root):
                if "__pycache__" in dirpath:
                    continue
                for name in filenames:
                    path = os.path.join(dirpath, name)
                    with open(path, encoding="utf-8", errors="ignore") as fh:
                        low = fh.read().lower()
                    for term in FORBIDDEN:
                        with self.subTest(file=path, term=term[::-1]):
                            self.assertNotIn(term, low)


if __name__ == "__main__":
    unittest.main()
