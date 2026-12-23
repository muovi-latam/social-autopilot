import os
import sys

TESTS = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.dirname(TESTS)
SKILLS = os.path.dirname(LIB)
REPO = os.path.dirname(SKILLS)
EXAMPLE_BRAND = os.path.join(REPO, "brands", "example")
OPEN_BRAND = os.path.join(TESTS, "fixtures", "open-brand")
if LIB not in sys.path:
    sys.path.insert(0, LIB)
