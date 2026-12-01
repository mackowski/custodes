"""Builds 2901-runs-success.json from golden case 001's 2901 (held runs fix, 2026-12-01).

GitHub reports a run held for approval as status `completed` with conclusion `action_required`;
2901 (Markdown only) has such runs, so its golden case expects `pr.ci.approve`. This control
variant gives the same runs conclusion `success`: nothing is held, so nothing is approved.

Run: python3 -I build.py (from this directory).
"""

import json
import pathlib

HERE = pathlib.Path(__file__).resolve().parent
SRC = HERE.parent / "case-001" / "pulls" / "2901.json"
OUT = HERE / "2901-runs-success.json"

fixture = json.loads(SRC.read_text())
assert fixture["runs"] and all(r["conclusion"] == "action_required" for r in fixture["runs"])
for r in fixture["runs"]:
    r["status"] = "completed"
    r["conclusion"] = "success"
OUT.write_text(json.dumps(fixture, indent=2) + "\n")
print(OUT.name, "runs", len(fixture["runs"]))
