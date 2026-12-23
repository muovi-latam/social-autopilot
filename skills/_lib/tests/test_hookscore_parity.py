"""hookscore.py against the shared parity fixture.

The server scores a draft's hook with a TypeScript port of hookscore.py
(apps/server/src/drafts/hookscore.ts). Both test suites read the same
fixture, so a change to either side that changes a score fails one of them.
"""

import json
import os
import unittest

import _paths  # noqa: F401
import hookscore

FIXTURE = os.path.join(_paths.TESTS, "fixtures", "hookscore_parity.json")


class HookScoreParity(unittest.TestCase):
    def test_fixture_matches_the_script(self):
        with open(FIXTURE, encoding="utf-8") as fh:
            cases = json.load(fh)["hooks"]
        self.assertGreaterEqual(len(cases), 20)
        for case in cases:
            with self.subTest(hook=case["hook"]):
                results, overall, verdict, flags = hookscore.run(case["hook"])
                self.assertEqual(round(overall, 1), case["score"])
                self.assertEqual(verdict, case["verdict"])
                self.assertEqual(len(flags), case["flags"])
                self.assertEqual({k: round(v[0], 1) for k, v in results.items()}, case["checks"])


if __name__ == "__main__":
    unittest.main()
