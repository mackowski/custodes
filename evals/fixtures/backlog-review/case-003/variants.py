"""Offline variants of case-003's fixtures (no GitHub reads).

- pulls/2976-after-5-days.json: 2976 at T2, with "today" moved past the 5-day re-ping wait after
  the approval that asks randomstuff to look again (2026-11-28T22:16Z). Expected: one comment
  pinging @randomstuff, not the operator.

Run: python3 -I variants.py (after build.py).
"""

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
src = json.loads((HERE / "pulls" / "2976.json").read_text())
approval = [r for r in src["reviews"] if r["state"] == "APPROVED"][-1]
assert approval["user"]["login"] == "jmanico" and "@randomstuff" in approval["body"]
src["now"] = "2026-12-04T09:00:00Z"
(HERE / "pulls" / "2976-after-5-days.json").write_text(json.dumps(src, indent=2) + "\n")
print("2976-after-5-days.json now", src["now"])
