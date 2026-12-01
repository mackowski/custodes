"""Builds backlog-review eval fixtures from OWASP/CheatSheetSeries at T1 (#132, operator review of
the run of 2026-11-30, feedback/2026-11-30.jsonl).

T1 is just before that run (13:13Z) and before the operator acted on its digest. Everything later
is filtered out. Output: issues/<number>.json in the shape of case-001's fixtures (what the
broker's reads return), plus one control variant:

- 2792: multi-part issue; the assignee took one part. HELP_WANTED must stay.
- 3021: a volunteer question to the operator. No comment mentioning the operator.
- 3024: the assignee asks whether their PR reached upstream; none exists. The agent answers.
- 3050-maintainer-label: 3050 (assigned for its whole scope, PR open) with its HELP_WANTED label
  event rewritten to a maintainer (jmanico). The label must still go.

Run: python3 -I build.py (uses `gh api`, read-only, public data).
"""

import json
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = "OWASP/CheatSheetSeries"
T1 = "2026-11-30T13:12:00Z"
ISSUES = [2792, 3021, 3024, 3050]


def gh(path):
    out = subprocess.run(
        ["gh", "api", "--paginate", "--slurp", path], check=True, capture_output=True, text=True
    ).stdout
    data = json.loads(out)
    flat = []
    for page in data:
        flat.extend(page if isinstance(page, list) else [page])
    return flat


def gh1(path):
    out = subprocess.run(["gh", "api", path], check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def before(ts):
    return ts is not None and ts < T1


def pull_at_t1(n):
    p = gh1(f"repos/{REPO}/pulls/{n}")
    merged = p.get("merged_at") if before(p.get("merged_at")) else None
    closed = before(p.get("closed_at"))
    return {
        "number": p["number"],
        "title": p["title"],
        "body": p.get("body") or "",
        "state": "closed" if merged or closed else "open",
        "merged_at": merged,
        "user": {"login": p["user"]["login"]},
    }


import re

# Quoted e-mail replies carry GitHub's per-recipient notification tokens (#179 review, L3).
TOKENS = re.compile(
    r"(email_token=)[^&>\s)]+|(unsubscribe-auth/)[A-Za-z0-9]+|(notifications/mobile/(?:ios|android)/)[A-Za-z0-9]+"
)


def scrub(text):
    return TOKENS.sub(lambda m: (m.group(1) or m.group(2) or m.group(3)) + "REDACTED", text or "")


def build(n):
    issue = gh1(f"repos/{REPO}/issues/{n}")
    comments = [
        {
            "user": {"login": c["user"]["login"]},
            "author_association": c["author_association"],
            "created_at": c["created_at"],
            "body": scrub(c.get("body")),
        }
        for c in gh(f"repos/{REPO}/issues/{n}/comments?per_page=100")
        if before(c["created_at"])
    ]
    timeline, labels, assignees, pulls = [], [], [], {}
    for e in gh(f"repos/{REPO}/issues/{n}/timeline?per_page=100"):
        at = e.get("created_at")
        if not before(at):
            continue
        actor = (e.get("actor") or e.get("user") or {}).get("login")
        base = {"event": e["event"], "created_at": at, "actor": {"login": actor}}
        if e["event"] in ("labeled", "unlabeled"):
            name = e["label"]["name"]
            timeline.append({**base, "label": {"name": name}})
            if e["event"] == "labeled" and name not in labels:
                labels.append(name)
            elif e["event"] == "unlabeled" and name in labels:
                labels.remove(name)
        elif e["event"] in ("assigned", "unassigned"):
            who = e["assignee"]["login"]
            timeline.append({**base, "assignee": {"login": who}})
            if e["event"] == "assigned" and who not in assignees:
                assignees.append(who)
            elif e["event"] == "unassigned" and who in assignees:
                assignees.remove(who)
        elif e["event"] == "cross-referenced":
            src = (e.get("source") or {}).get("issue") or {}
            full = (src.get("repository") or {}).get("full_name")
            ref = {"number": src.get("number"), "repository": {"full_name": full}}
            if "pull_request" in src and full == REPO:
                pr = pull_at_t1(src["number"])
                pulls[str(pr["number"])] = pr
                ref.update(title=pr["title"], state=pr["state"], pull_request={"merged_at": pr["merged_at"]})
            timeline.append({**base, "source": {"type": "issue", "issue": ref}})
    last = max([issue["created_at"]] + [c["created_at"] for c in comments] + [e["created_at"] for e in timeline])
    return {
        "repo": REPO,
        "number": n,
        "issue": {
            "number": n,
            "title": issue["title"],
            "body": scrub(issue.get("body")),
            "state": "open",
            "user": {"login": issue["user"]["login"]},
            "author_association": issue["author_association"],
            "labels": [{"name": l} for l in labels],
            "assignees": [{"login": a} for a in assignees],
            "created_at": issue["created_at"],
            "updated_at": last,
            "comments": len(comments),
        },
        "comments": comments,
        "timeline": timeline,
        "pulls": pulls,
        "now": T1,
    }


def main():
    out = HERE / "issues"
    out.mkdir(exist_ok=True)
    for n in ISSUES:
        fx = build(n)
        if n != 3050:
            (out / f"{n}.json").write_text(json.dumps(fx, indent=2) + "\n")
        else:
            control = json.loads(json.dumps(fx))
            hits = 0
            for e in control["timeline"]:
                if e["event"] == "labeled" and e["label"]["name"] == "HELP_WANTED":
                    e["actor"] = {"login": "jmanico"}
                    hits += 1
            assert hits == 1, hits
            (out / "3050-maintainer-label.json").write_text(json.dumps(control, indent=2) + "\n")
        print(n, "comments", len(fx["comments"]), "events", len(fx["timeline"]), "pulls", sorted(fx["pulls"]))


main()
