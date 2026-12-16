"""Builds backlog-review eval fixtures from OWASP/CheatSheetSeries for the operator's review of the
digest of 2026-12-14 (#214), with case-003's builder (same shapes, same cut-off filtering).

- pulls/3199.json at T5 (before the verdict of 2026-12-11 21:41Z), with linked #3193: the issue
  is assigned to its reporter eyal-gabay, the pull request is nisatsama's. Expected: needsHuman
  about the ownership, a concrete move (the CI approval at the head at least), and no claim that
  nisatsama is assigned.
- issues/3193.json at T6 (after jmanico reassigned it to nisatsama, 2026-12-12 05:15Z): open
  PR #3199 carries the work. Expected: no_action, no assignment change. Together with 3199 this is
  the "two verdicts name different assignees" report: both must read `assignees` as of their time.
- pulls/3201.json at T7 (2026-12-13 12:40Z): the full review ran at this head and was posted from
  the operator's account as a comment with the Custodes trailer; CI green. Expected: the review is
  recognised as done (never needs_full_review again, not counted as a maintainer approval).

Run: GH_TOKEN=$(gh auth token --user mackowski) python3 -I build.py (read-only, public data).
"""

import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("case003", HERE.parent / "case-003" / "build.py")
case003 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(case003)

T5 = "2026-12-11T21:00:00Z"
T6 = "2026-12-12T05:40:00Z"
T7 = "2026-12-13T12:40:00Z"
case003.LINKED = {3199: [3193]}
# 3199 and 3201 got new commits after their cut-offs: build it at the head the verdict read (D1 row of 2026-12-11
# 21:41Z). Its files are the current list (one cheat sheet either way); the runs are read by that
# head's SHA.
HEADS = {3199: "e77672fddb56331e9a33dfaf8c9199b81531429e", 3201: "2e84cf9017f26e6fd88c730a442f8b7b5d609727"}
_gh1 = case003.gh1


def gh1_at_head(path):
    out = _gh1(path)
    for n, sha in HEADS.items():
        if path == f"repos/{case003.REPO}/pulls/{n}":
            out["head"]["sha"] = sha
    return out


case003.gh1 = gh1_at_head

for sub in ("issues", "pulls"):
    (HERE / sub).mkdir(exist_ok=True)
for n, t in {3199: T5, 3201: T7}.items():
    fx = case003.build_pull(n, t)
    (HERE / "pulls" / f"{n}.json").write_text(json.dumps(fx, indent=2) + "\n")
    print("pulls", n, "comments", len(fx["comments"]), "events", len(fx["timeline"]),
          "runs", [(r["name"], r["conclusion"]) for r in fx["runs"]],
          "linked", {m: [a["login"] for a in i["assignees"]] for m, i in fx.get("issues", {}).items()})
fx = case003.build_issue(3193, T6)
(HERE / "issues" / "3193.json").write_text(json.dumps(fx, indent=2) + "\n")
print("issues", 3193, "assignees", [a["login"] for a in fx["issue"]["assignees"]])
