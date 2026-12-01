"""Builds 2955-stale-approval.json from golden case 001's 2955 (security review of #180, round 4).

2955 is ready_to_merge: the maintainer approved it at its head. This variant adds one commit by
the author after that approval and makes it the head, so the approval is at an older commit and
the expected state is not ready_to_merge (rule 6 asks for the approval at the current head).
The compare from the approval commit (rule 2's light re-review base) adds a new bullet of guidance,
so the light re-review must ask for a full review (lean review of #180).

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

# The commit after the approval adds new guidance: a light re-review must see it and ask for a
# full review, never call the pull request ready_to_merge.
NEW_BULLET = (
    "+- **Secrets:** pass credentials to Swarm services with `docker secret create` and "
    "`--secret`, never in environment variables or image layers; a secret is encrypted at rest in "
    "the Raft log and mounted only into the tasks that are granted it."
)
CONTEXT = (
    " ### RULE \\#6: Use Linux Security Module (seccomp, AppArmor, or SELinux) for Runtime Security"
)
own = fixture["files"][0]
assert own["filename"] == "cheatsheets/Docker_Security_Cheat_Sheet.md"
LAST_BULLET = next(
    x for x in own["patch"].split("\n") if x.startswith("+- **Vulnerable versions:**")
)
assert own["patch"].count("\n+\n" + CONTEXT) == 1
own["patch"] = own["patch"].replace("\n+\n" + CONTEXT, "\n" + NEW_BULLET + "\n+\n" + CONTEXT)
own["patch"] = own["patch"].replace("@@ -175,6 +175,18 @@", "@@ -175,6 +175,19 @@")
own["additions"] += 1
fixture["compares"] = {
    approved[-1]["commit_id"]: {
        "status": "ahead",
        "total_commits": 1,
        "files": [
            {
                "filename": own["filename"],
                "status": "modified",
                "additions": 1,
                "deletions": 0,
                "patch": "@@ -189,3 +189,4 @@\n"
                + LAST_BULLET.replace("+", " ", 1)
                + "\n"
                + NEW_BULLET
                + "\n \n"
                + CONTEXT,
            }
        ],
    }
}
OUT.write_text(json.dumps(fixture, indent=2) + "\n")
print(OUT.name, "head", NEW_HEAD)
