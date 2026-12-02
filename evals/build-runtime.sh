#!/usr/bin/env bash
# Bundles workers/agents/scripts/eval-backlog-runtime.ts (the runtime, the shipped agent.md files and the
# policy) and scripts/eval-review-replay.ts (cheatsheet-review's pipeline, #161) for Node, so the
# promptfoo providers run exactly what the agents run. Run from the repo root before a
# backlog-review or cheatsheet-review-replay eval (evals.yml does).
set -euo pipefail
cd "$(dirname "$0")/../workers/agents"
pnpm exec esbuild scripts/eval-backlog-runtime.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --loader:.md=text \
  --outfile=../../evals/output/backlog-runtime.mjs \
  --log-level=warning
pnpm exec esbuild scripts/eval-review-replay.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --outfile=../../evals/output/review-replay.mjs \
  --log-level=warning
