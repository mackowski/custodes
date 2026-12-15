"""Builds backlog-review eval fixtures from OWASP/CheatSheetSeries for the operator's review of the
run of 2026-12-01 (feedback/2026-12-01.jsonl). Everything later than each item's cut-off is
filtered out. Output in the shapes of case-001 (pulls) and case-002 (issues), what the broker's
reads return:

- issues/3019.json at T2: the operator offered the work to the reporter, who accepted; nobody
  assigned, HELP_WANTED on it. Expected: issue.assign of the reporter, HELP_WANTED removed.
- pulls/2976.json at T2: a maintainer's CHANGES_REQUESTED still stands, another maintainer's
  approval asks them to look again; runs held at a head that changes cheat sheets and Index.md.
  Expected: waiting_maintainer, no comment inside the re-ping wait, pr.ci.approve at the head
  (Index.md eligible since 2026-12-02). Runs approved by the operator after T2 are put back in
  GitHub's held shape (status completed, conclusion action_required).
- pulls/3060.json at T2, with its linked issue #2987 (issues map): the author is not assigned on
  the issue the PR links. Expected: needsHuman.
- pulls/3056.json and pulls/3058.json at T3, after the operator approved their runs: a check
  failed at the head (Index Drift Check, Markdown Link Check). Expected: waiting_author, a comment
  naming the failed check, no review label.

T2 is just before the run of 2026-12-01 (its last item changed at 08:34Z, verdicts before
12:17Z); T3 is after the operator approved the held runs (12:51-12:57Z) and before their next
action (13:11Z).

Run: GH_TOKEN=$(gh auth token --user mackowski) python3 -I build.py (read-only, public data).
"""

import json
import re
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = "OWASP/CheatSheetSeries"
T2 = "2026-12-01T09:00:00Z"
T3 = "2026-12-01T13:00:00Z"
ISSUES = {3019: T2}
PULLS = {2976: T2, 3060: T2, 3056: T3, 3058: T3}
# Issues a pull request links whose state the agent reads (at the pull request's cut-off).
LINKED = {2976: [2973], 3060: [2987]}
MAINTAINER = {"OWNER", "MEMBER", "COLLABORATOR"}

# GitHub's per-recipient notification tokens in quoted e-mail replies (as case-002's build.py).
TOKENS = re.compile(
    r"(email_token=)[^&>\s)]+|(unsubscribe-auth/)[A-Za-z0-9]+|(notifications/mobile/(?:ios|android)/)[A-Za-z0-9]+"
)
REVIEW_COMMENT_FIELDS = ("id", "pull_request_review_id", "in_reply_to_id", "path", "original_line",
                         "original_commit_id", "created_at")


def scrub(text):
    return TOKENS.sub(lambda m: (m.group(1) or m.group(2) or m.group(3)) + "REDACTED", text or "")


def gh(path):
    out = subprocess.run(
        ["gh", "api", "--paginate", "--slurp", path], check=True, capture_output=True, text=True
    ).stdout
    flat = []
    for page in json.loads(out):
        flat.extend(page if isinstance(page, list) else [page])
    return flat


def gh1(path):
    return json.loads(subprocess.run(["gh", "api", path], check=True, capture_output=True, text=True).stdout)


def login(o):
    return (o or {}).get("login")


def conversation(n, t):
    """Comments, timeline, labels and assignees of an issue or pull request at `t`."""
    before = lambda ts: ts is not None and ts < t  # noqa: E731
    comments = [
        {
            "user": {"login": login(c["user"])},
            "author_association": c["author_association"],
            "created_at": c["created_at"],
            "body": scrub(c.get("body")),
        }
        for c in gh(f"repos/{REPO}/issues/{n}/comments?per_page=100")
        if before(c["created_at"])
    ]
    timeline, labels, assignees = [], [], []
    for e in gh(f"repos/{REPO}/issues/{n}/timeline?per_page=100"):
        ev = e.get("event")
        at = e.get("created_at") or e.get("submitted_at") or (e.get("committer") or {}).get("date")
        if not before(at):
            continue
        actor = {"login": login(e.get("actor") or e.get("user"))}
        if ev in ("labeled", "unlabeled"):
            name = e["label"]["name"]
            timeline.append({"event": ev, "created_at": at, "actor": actor, "label": {"name": name}})
            if ev == "labeled" and name not in labels:
                labels.append(name)
            elif ev == "unlabeled" and name in labels:
                labels.remove(name)
        elif ev in ("assigned", "unassigned"):
            who = login(e["assignee"])
            timeline.append({"event": ev, "created_at": at, "actor": actor, "assignee": {"login": who}})
            if ev == "assigned" and who not in assignees:
                assignees.append(who)
            elif ev == "unassigned" and who in assignees:
                assignees.remove(who)
        elif ev == "cross-referenced":
            src = (e.get("source") or {}).get("issue") or {}
            full = (src.get("repository") or {}).get("full_name")
            ref = {"number": src.get("number"), "repository": {"full_name": full}}
            if "pull_request" in src and full == REPO:
                merged = (src.get("pull_request") or {}).get("merged_at")
                closed = src.get("closed_at")
                ref.update(
                    title=src.get("title"),
                    state="closed" if before(closed) else "open",
                    pull_request={"merged_at": merged if before(merged) else None},
                )
            timeline.append({"event": ev, "created_at": at, "actor": actor, "source": {"type": "issue", "issue": ref}})
        elif ev == "committed":
            # No message: the timeline tool never shows it, and it can carry an e-mail.
            timeline.append({"event": ev, "sha": e.get("sha"), "committer": {"date": at}})
        elif ev == "reviewed":
            timeline.append(
                {"event": ev, "submitted_at": at, "user": actor, "state": e.get("state"), "body": scrub(e.get("body"))}
            )
        elif ev in ("review_requested", "review_request_removed"):
            timeline.append(
                {"event": ev, "created_at": at, "actor": actor,
                 "requested_reviewer": {"login": login(e.get("requested_reviewer"))}}
            )
        elif ev in ("ready_for_review", "head_ref_force_pushed", "renamed", "review_dismissed"):
            timeline.append({"event": ev, "created_at": at, "actor": actor})
    return comments, timeline, labels, assignees


def issue_at(n, t):
    issue = gh1(f"repos/{REPO}/issues/{n}")
    comments, timeline, labels, assignees = conversation(n, t)
    last = max([issue["created_at"]] + [c["created_at"] for c in comments]
               + [e.get("created_at") or e.get("submitted_at") or e["committer"]["date"] for e in timeline])
    return {
        "number": n,
        "title": issue["title"],
        "body": scrub(issue.get("body")),
        "state": "open",
        "user": {"login": login(issue["user"])},
        "author_association": issue["author_association"],
        "labels": [{"name": l} for l in labels],
        "assignees": [{"login": a} for a in assignees],
        "created_at": issue["created_at"],
        "updated_at": last,
        "comments": len(comments),
    }, comments, timeline


def build_issue(n, t):
    issue, comments, timeline = issue_at(n, t)
    return {"repo": REPO, "number": n, "issue": issue, "comments": comments, "timeline": timeline,
            "pulls": {}, "now": t}


def build_pull(n, t):
    pr = gh1(f"repos/{REPO}/pulls/{n}")
    head = pr["head"]["sha"]
    commit = gh1(f"repos/{REPO}/commits/{head}")
    # The head now must be the head at t: no push since.
    assert commit["commit"]["committer"]["date"] < t, (n, "pushed after the cut-off")
    issue, comments, timeline = issue_at(n, t)
    reviews = [
        {
            "id": r["id"],
            "user": {"login": login(r["user"])},
            "author_association": r["author_association"],
            "state": r["state"],
            "submitted_at": r["submitted_at"],
            "body": scrub(r.get("body")),
            "commit_id": r["commit_id"],
        }
        for r in gh(f"repos/{REPO}/pulls/{n}/reviews?per_page=100")
        if r.get("submitted_at") and r["submitted_at"] < t
    ]
    review_comments = [
        {**{k: c.get(k) for k in REVIEW_COMMENT_FIELDS}, "user": {"login": login(c["user"])},
         "author_association": c["author_association"], "body": scrub(c.get("body"))}
        for c in gh(f"repos/{REPO}/pulls/{n}/comments?per_page=100")
        if c["created_at"] < t
    ]
    files = [
        {k: f.get(k) for k in ("filename", "previous_filename", "status", "additions", "deletions", "patch") if k in f}
        for f in gh(f"repos/{REPO}/pulls/{n}/files?per_page=100")
    ]
    runs = []
    for r in gh1(f"repos/{REPO}/actions/runs?head_sha={head}&per_page=100")["workflow_runs"]:
        if r["created_at"] >= t:
            continue
        started_later = (r.get("run_started_at") or "") >= t
        runs.append(
            {
                "id": r["id"],
                "workflow_id": r["workflow_id"],
                "name": r["name"],
                "event": r["event"],
                # A run that started after the cut-off was held for approval until then.
                "status": "completed",
                "conclusion": "action_required" if started_later else r["conclusion"],
                "head_sha": r["head_sha"],
                "created_at": r["created_at"],
            }
        )
        assert started_later or r["status"] == "completed", (n, r["id"])
    # The light re-review's base: the latest maintainer review (as the pull_compare tool picks it).
    qualifying = [
        r for r in reviews
        if r["author_association"] in MAINTAINER
        and (r["state"] in ("CHANGES_REQUESTED", "APPROVED") or (r["state"] == "COMMENTED" and r["body"].strip()))
    ]
    compares = {}
    if qualifying and qualifying[-1]["commit_id"] != head:
        base = qualifying[-1]["commit_id"]
        c = gh1(f"repos/{REPO}/compare/{base}...{head}")
        compares[base] = {
            "status": c.get("status"),
            "total_commits": c.get("total_commits"),
            "files": [
                {k: f.get(k) for k in ("filename", "previous_filename", "status", "additions", "deletions", "patch") if k in f}
                for f in c.get("files", [])
            ],
        }
    issue.update(draft=pr["draft"], merged_at=None, head={"sha": head})
    issues = {}
    for m in LINKED.get(n, []):
        linked, _, _ = issue_at(m, t)
        issues[str(m)] = linked
    out = {"repo": REPO, "number": n, "kind": "pull", "issue": issue, "comments": comments, "reviews": reviews,
           "review_comments": review_comments, "timeline": timeline, "files": files, "runs": runs,
           "compares": compares, "pulls": {}, "now": t}
    if issues:
        out["issues"] = issues
    return out


def main():
    for sub, items, fn in (("issues", ISSUES, build_issue), ("pulls", PULLS, build_pull)):
        (HERE / sub).mkdir(exist_ok=True)
        for n, t in items.items():
            fx = fn(n, t)
            (HERE / sub / f"{n}.json").write_text(json.dumps(fx, indent=2) + "\n")
            print(sub, n, "comments", len(fx["comments"]), "events", len(fx["timeline"]),
                  "runs", [(r["name"], r["conclusion"]) for r in fx.get("runs", [])])


if __name__ == "__main__":
    main()
