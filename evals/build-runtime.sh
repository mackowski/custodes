#!/usr/bin/env bash
# Bundles workers/agents/scripts/eval-backlog-runtime.ts (the runtime, the shipped agent.md files and the
# policy), scripts/eval-review-replay.ts (cheatsheet-review's pipeline, #161) and
# scripts/eval-review-deep.ts (its deep pass, ADR 0027) and scripts/eval-supervisor.ts (the
# supervisor's judge, #135, ADR 0031) for Node, so the promptfoo providers and the supervisor
# assertion run exactly what the agents run. Run from the repo root before a backlog-review,
# cheatsheet-review-*, self-improvement or supervisor eval (evals.yml does).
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
pnpm exec esbuild scripts/eval-review-deep.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --outfile=../../evals/output/review-deep.mjs \
  --log-level=warning
pnpm exec esbuild scripts/eval-supervisor.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --loader:.md=text \
  --outfile=../../evals/output/supervisor.mjs \
  --log-level=warning
