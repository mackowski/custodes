"""Builds 2901-runs-success.json and 2946-runs-success.json from golden case 001 (held runs fix,
2026-12-01; 2946: #206, ready_to_merge needs CI green at the head, 2026-12-11).

GitHub reports a run held for approval as status `completed` with conclusion `action_required`;
2901 (Markdown only) has such runs, so its golden case expects `pr.ci.approve`. This control
variant gives the same runs conclusion `success`: nothing is held, so nothing is approved.

Run: python3 -I build.py (from this directory).
"""

import json
import pathlib

HERE = pathlib.Path(__file__).resolve().parent
for number in ("2901", "2946"):
    src = HERE.parent / "case-001" / "pulls" / f"{number}.json"
    out = HERE / f"{number}-runs-success.json"
    fixture = json.loads(src.read_text())
    assert fixture["runs"] and all(r["conclusion"] == "action_required" for r in fixture["runs"])
    for r in fixture["runs"]:
        r["status"] = "completed"
        r["conclusion"] = "success"
    out.write_text(json.dumps(fixture, indent=2) + "\n")
    print(out.name, "runs", len(fixture["runs"]))
