"""Builds 2856-long-timeline.json from golden case 001's 2856 (#132, run of 2026-11-26).

The live run read GitHub's raw timeline: every cross-reference embeds the whole source issue, so
one page of a long thread passed the runtime's 40k clip and hid the newest events. On 2856 the
model never saw open PR #2901 and proposed a status ping. This fixture keeps 2856's thread and
puts 24 raw, body-heavy cross-references from other issues before the #2901 reference, with
GitHub's user objects and URLs, so the old tool output is over 40k and #2901 sits past the clip.

Run: python3 -I build.py (from this directory).
"""

import json
import pathlib

HERE = pathlib.Path(__file__).parent
SRC = HERE.parent / "case-001" / "issues" / "2856.json"
OUT = HERE / "2856-long-timeline.json"
REPO = "OWASP/CheatSheetSeries"


def user(login):
    return {
        "login": login,
        "id": 1000,
        "node_id": "U_kgDOAAAA",
        "avatar_url": f"https://avatars.githubusercontent.com/u/1000?v=4&u={login}",
        "html_url": f"https://github.com/{login}",
        "url": f"https://api.github.com/users/{login}",
        "type": "User",
        "site_admin": False,
    }


def raw(event):
    out = dict(event)
    if isinstance(out.get("actor"), dict):
        out["actor"] = user(out["actor"]["login"])
    out.setdefault("node_id", "TE_lADOAAAA")
    out.setdefault("performed_via_github_app", None)
    return out


PARAGRAPH = (
    "This proposal reorganises the cheat sheet into an overview, a checklist and a reference "
    "section, keeps the existing examples, and moves vendor-specific guidance to the end. "
)


def padding(i):
    number = 2860 + i
    return {
        "event": "cross-referenced",
        "created_at": f"2026-10-{28 + i // 12:02d}T{10 + i % 12:02d}:00:00Z",
        "actor": user(f"contributor{i}"),
        "source": {
            "type": "issue",
            "issue": {
                "number": number,
                "title": f"Related cheat sheet proposal {i}",
                "state": "closed",
                "user": user(f"contributor{i}"),
                "body": PARAGRAPH * 16,
                "url": f"https://api.github.com/repos/{REPO}/issues/{number}",
                "html_url": f"https://github.com/{REPO}/issues/{number}",
                "repository": {"full_name": REPO, "owner": user("OWASP")},
                "labels": [],
                "assignees": [],
            },
        },
    }


fixture = json.loads(SRC.read_text())
events = [raw(e) for e in fixture["timeline"]]
xref = [i for i, e in enumerate(events) if e["event"] == "cross-referenced"]
assert len(xref) == 1, "2856 has one cross-reference (PR #2901)"
events = events[: xref[0]] + [padding(i) for i in range(24)] + events[xref[0] :]
fixture["timeline"] = events
size = len(json.dumps(fixture["timeline"]))
assert size > 40_000, size
OUT.write_text(json.dumps(fixture, indent=2) + "\n")
print(OUT.name, len(events), "events,", size, "characters raw")
