"""Builds 2955-stale-approval.json from golden case 001's 2955 (security review of #180, round 4).

2955 is ready_to_merge: the maintainer approved it at its head. This variant adds one commit by
the author after that approval and makes it the head, so the approval is at an older commit and
the expected state is needs_rereview (rule 6 asks for the approval at the current head).

Run: python3 -I build.py (from this directory).
"""

import json
import pathlib

HERE = pathlib.Path(__file__).parent
SRC = HERE.parent / "case-001" / "pulls" / "2955.json"
OUT = HERE / "2955-stale-approval.json"
NEW_HEAD = "7e3b1c0d9a8f6e5d4c3b2a1908f7e6d5c4b3a291"

fixture = json.loads(SRC.read_text())
approved = [r for r in fixture["reviews"] if r["state"] == "APPROVED"]
assert approved and approved[-1]["commit_id"] == fixture["issue"]["head"]["sha"]
fixture["timeline"].append(
    {"event": "committed", "sha": NEW_HEAD, "committer": {"date": "2026-11-16T14:05:00Z"}}
)
fixture["issue"]["head"]["sha"] = NEW_HEAD
OUT.write_text(json.dumps(fixture, indent=2) + "\n")
print(OUT.name, "head", NEW_HEAD)
