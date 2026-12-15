"""Builds the pull request fixtures of golden case 001 for backlog-review v2 (#132).

    python3 -I to_pull_fixtures.py            # from snapshot.json and compares.json
    python3 -I to_pull_fixtures.py --fetch    # first refresh compares.json with `gh api` (read-only)
    python3 -I to_pull_fixtures.py --fetch-review-comments   # first refresh review_comments.json

Reads snapshot.json (state at T0, see the README) and writes pulls/<number>.json in the shape the
runtime's read tools get for a pull request: the `pull` read (as `issue`, with `kind: "pull"`), its
issue comments, its reviews, its inline review comments (`review_comments`, from
review_comments.json: created at or before T0), and a timeline with commits, reviews, review requests, labels and
cross-references, in GitHub's API shapes, plus the issues it links (`issues`: LINKED, from issues/ at T0).
Expected states are in expected-pulls.json; see the README, "Scoring backlog-review v2".
"""

import json
import re
import subprocess
import sys
from pathlib import Path

# GitHub's per-recipient notification tokens in quoted e-mail replies (as case-002's build.py).
TOKENS = re.compile(
    r"(email_token=)[^&>\s)]+|(unsubscribe-auth/)[A-Za-z0-9]+|(notifications/mobile/(?:ios|android)/)[A-Za-z0-9]+"
)


def scrub(text):
    return TOKENS.sub(lambda m: (m.group(1) or m.group(2) or m.group(3)) + "REDACTED", text or "")

HERE = Path(__file__).resolve().parent
REPO = "OWASP/CheatSheetSeries"
POLICY = HERE.parents[3] / "workers" / "github-broker" / "policy" / "policy.json"
MAINTAINERS = set(json.loads(POLICY.read_text())["maintainers"].get(REPO, []))
# golden.json: "fork workflows held" at T0 for these pull requests.
HELD = {2976, 2946, 2901}
# Issues a pull request links whose state the agent reads, from issues/<number>.json (at T0, built by
# to_fixtures.py): the `issue` read of a linked number returns it (issues map, as case-003/004).
LINKED = {2946: [2931], 2901: [2856], 2976: [2973]}


def last_changes_requested(p):
    reviews = [e for e in p["timeline"] if e["event"] == "reviewed" and e.get("state") == "changes_requested"]
    return reviews[-1]["commit_id"] if reviews else None


def fetch_compares(prs):
    out = {}
    for p in prs.values():
        base, head = last_changes_requested(p), p["pr"]["head_sha_at_t0"]
        if base is None or base == head:
            continue
        raw = subprocess.run(
            ["gh", "api", f"repos/{REPO}/compare/{base}...{head}"], check=True, capture_output=True, text=True
        ).stdout
        c = json.loads(raw)
        out[f"{p['number']}:{base}"] = {
            "status": c.get("status"),
            "total_commits": c.get("total_commits"),
            "files": [
                {k: f.get(k) for k in ("filename", "previous_filename", "status", "additions", "deletions", "patch") if k in f}
                for f in c.get("files", [])
            ],
        }
    return out


# The fields of an inline review comment the `pull_review_comments` tool shows (no diff hunk, URLs).
# Only where it was written: GitHub moves `line` and `commit_id` along with pushes made after T0.
REVIEW_COMMENT_FIELDS = ("id", "pull_request_review_id", "in_reply_to_id", "path", "original_line",
                         "original_commit_id", "created_at")


def fetch_review_comments(numbers, t0):
    out = {}
    for n in numbers:
        raw = subprocess.run(
            ["gh", "api", f"repos/{REPO}/pulls/{n}/comments?per_page=100", "--paginate", "--slurp"],
            check=True, capture_output=True, text=True,
        ).stdout
        out[str(n)] = [
            {**{k: c.get(k) for k in REVIEW_COMMENT_FIELDS}, "user": {"login": c["user"]["login"]},
             "body": scrub(c.get("body"))}
            for page in json.loads(raw) for c in page if c["created_at"] <= t0
        ]
    return out


def assoc(login, author):
    if login in MAINTAINERS:
        return "MEMBER"
    return "CONTRIBUTOR" if login == author else "NONE"


def main():
    snap = json.loads((HERE / "snapshot.json").read_text())
    t0 = snap["t0"]
    expected = json.loads((HERE / "expected-pulls.json").read_text())["states"]
    prs = {x["number"]: x for x in snap["items"] if x["kind"] == "pr"}
    compares_path = HERE / "compares.json"
    if "--fetch" in sys.argv:
        compares_path.write_text(json.dumps(fetch_compares(prs), indent=1) + "\n")
    compares = json.loads(compares_path.read_text())
    review_comments_path = HERE / "review_comments.json"
    if "--fetch-review-comments" in sys.argv:
        review_comments_path.write_text(json.dumps(fetch_review_comments(expected, t0), indent=2) + "\n")
    review_comments = json.loads(review_comments_path.read_text())
    out = HERE / "pulls"
    out.mkdir(exist_ok=True)
    for n in expected:
        p = prs[int(n)]
        author = p["author"]
        tl = p["timeline"]
        comments, reviews, timeline = [], [], []
        for k, e in enumerate(tl):
            actor = e.get("actor")
            if e["event"] == "commented":
                comments.append(
                    {
                        "user": {"login": actor},
                        "author_association": assoc(actor, author),
                        "created_at": e["at"],
                        "body": scrub(e.get("body")),
                    }
                )
            elif e["event"] == "reviewed":
                review = {
                    "id": 1000 + k,
                    "user": {"login": actor},
                    "author_association": assoc(actor, author),
                    "state": (e.get("state") or "").upper(),
                    "submitted_at": e["at"],
                    "body": scrub(e.get("body")),
                    "commit_id": e.get("commit_id"),
                }
                reviews.append(review)
                timeline.append(
                    {
                        "event": "reviewed",
                        "submitted_at": e["at"],
                        "user": {"login": actor},
                        "state": e.get("state"),
                        "body": scrub(e.get("body")),
                    }
                )
            elif e["event"] == "committed":
                timeline.append(
                    {
                        "event": "committed",
                        "sha": e.get("sha"),
                        # No message: the timeline tool never shows it, and it can carry an e-mail.
                        "committer": {"date": e["at"]},
                    }
                )
            elif e["event"] in ("review_requested", "review_request_removed"):
                timeline.append(
                    {
                        "event": e["event"],
                        "created_at": e["at"],
                        "actor": {"login": actor},
                        "requested_reviewer": {"login": e.get("reviewer")},
                    }
                )
            elif e["event"] in ("labeled", "unlabeled"):
                timeline.append(
                    {
                        "event": e["event"],
                        "created_at": e["at"],
                        "actor": {"login": actor},
                        "label": {"name": e["label"]},
                    }
                )
            elif e["event"] in ("assigned", "unassigned"):
                timeline.append(
                    {
                        "event": e["event"],
                        "created_at": e["at"],
                        "actor": {"login": actor},
                        "assignee": {"login": e["assignee"]},
                    }
                )
            elif e["event"] == "cross-referenced":
                timeline.append(
                    {
                        "event": "cross-referenced",
                        "created_at": e["at"],
                        "actor": {"login": actor},
                        "source": {
                            "type": "issue",
                            "issue": {
                                "number": e["source_number"],
                                "repository": {"full_name": REPO},
                            },
                        },
                    }
                )
            elif e["event"] in ("ready_for_review", "head_ref_force_pushed", "renamed"):
                timeline.append({"event": e["event"], "created_at": e["at"], "actor": {"login": actor}})
        last = max([p["created_at"]] + [e["at"] for e in tl if e.get("at")])
        pull = {
            "number": p["number"],
            "title": p["title"],
            "body": scrub(p.get("body")),
            "state": "open",
            "draft": p["pr"]["draft"],
            "user": {"login": author},
            "author_association": assoc(author, author),
            "labels": [{"name": l} for l in p["labels_at_t0"]],
            "assignees": [{"login": a} for a in p["assignees_at_t0"]],
            "created_at": p["created_at"],
            "updated_at": last,
            "merged_at": None,
            "comments": len(comments),
            "head": {"sha": p["pr"]["head_sha_at_t0"]},
        }
        fixture = {
            "repo": REPO,
            "number": p["number"],
            "kind": "pull",
            "issue": pull,
            "comments": comments,
            "reviews": reviews,
            # The association as for comments and reviews here (the API now says COLLABORATOR).
            "review_comments": [
                {**c, "author_association": assoc(c["user"]["login"], author)} for c in review_comments.get(n, [])
            ],
            "timeline": timeline,
            "files": [
                {
                    "filename": x["path"],
                    "status": x["status"],
                    "additions": x["additions"],
                    "deletions": x["deletions"],
                    "patch": x.get("patch") or "",
                }
                for x in p["pr"]["files"]
            ],
            "runs": [
                {
                    "id": r["id"],
                    "name": r["workflow"],
                    "event": "pull_request",
                    # GitHub's shape of a run held for approval (the `?status=` filter matches the
                    # conclusion): status completed, conclusion action_required.
                    "status": "completed",
                    "conclusion": "action_required",
                    "head_sha": p["pr"]["head_sha_at_t0"],
                }
                for r in p["pr"]["workflow_runs"]
            ]
            if p["number"] in HELD
            else [],
            "compares": {
                k.split(":", 1)[1]: v for k, v in compares.items() if k.split(":", 1)[0] == str(p["number"])
            },
            "pulls": {},
            "now": t0,
        }
        if p["number"] in LINKED:
            fixture["issues"] = {
                str(m): json.loads((HERE / "issues" / f"{m}.json").read_text())["issue"] for m in LINKED[p["number"]]
            }
        (out / f"{n}.json").write_text(json.dumps(fixture, indent=2) + "\n")
    print(f"wrote {len(expected)} pull request fixtures")


main()
