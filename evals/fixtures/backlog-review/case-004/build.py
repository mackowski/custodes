"""Builds backlog-review eval fixtures from OWASP/CheatSheetSeries for the operator's review of the
run of 2026-12-02 (feedback/2026-12-02.jsonl), with case-003's builder (same shapes, same
cut-off filtering).

- pulls/3071.json, pulls/3076.json, pulls/3078.json at T4, each with its linked issue (issues
  map): the pull request's author IS assigned on the issue it links. The run set needsHuman on
  all three because the `issue` tool did not return assignees. Expected: no needsHuman,
  needs_full_review.
- pulls/3056.json at T4, with linked #3050 (author assigned): the PR removed a Python code block,
  so the language icon in Index.md changed; the operator asked on 2026-12-01 to regenerate
  Index.md (Index Drift Check failed) and the author pushed the regeneration. Expected:
  needs_rereview, no comment asking to restore Index.md, no WAITING_UPDATE added, pr.ci.approve
  at the head (Index.md is eligible since 2026-12-02).

T4 is just before the run of 2026-12-02 (11:41Z); no head was pushed after it.

Run: GH_TOKEN=$(gh auth token --user mackowski) python3 -I build.py (read-only, public data).
"""

import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("case003", HERE.parent / "case-003" / "build.py")
case003 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(case003)

T4 = "2026-12-02T11:00:00Z"
PULLS = {3071: T4, 3076: T4, 3078: T4, 3056: T4}
# The issue each pull request links, read at the pull request's cut-off.
case003.LINKED = {3071: [3069], 3076: [2793], 3078: [3061], 3056: [3050]}

(HERE / "pulls").mkdir(exist_ok=True)
for n, t in PULLS.items():
    fx = case003.build_pull(n, t)
    author = fx["issue"]["user"]["login"]
    for m, linked in fx["issues"].items():
        assert author in [a["login"] for a in linked["assignees"]], (n, m, "author not assigned")
    (HERE / "pulls" / f"{n}.json").write_text(json.dumps(fx, indent=2) + "\n")
    print("pulls", n, "comments", len(fx["comments"]), "events", len(fx["timeline"]),
          "linked", {m: [a["login"] for a in i["assignees"]] for m, i in fx["issues"].items()})
