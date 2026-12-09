# Image of cheatsheet-review's run_in_sandbox (#161 item 6, ADR 0025): the RunSandbox Durable Object
# starts it with no network and destroys it after every call. Built and pushed by `wrangler deploy`
# in CI (workers/cheatsheet-review/wrangler.jsonc, `containers[].images.base`).
# Both base images are pinned by digest and bumped by Dependabot (.github/dependabot.yml). The shim
# tag must equal the @cloudflare/sandbox npm version in workers/agents/package.json (1.0.3): bump
# them together.
FROM --platform=linux/amd64 node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

# What the reviewer reproduces claims with: git, bash (already in the base), python3.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system user.name sandbox \
  && git config --system user.email sandbox@invalid \
  && git config --system init.defaultBranch main

# Helper that @cloudflare/sandbox's Files runs to write the script into the container.
COPY --from=docker.io/cloudflare/sandbox:1.0.3@sha256:fc1740c3cba26461f0ab1771287c84018ab2cca43a70ebb823087c85d780aaec /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

# The script runs as this unprivileged user (`setpriv` in SANDBOX_COMMAND, sandbox.ts), under a
# `timeout` and a shell that stay root, so it cannot signal them or reach their /proc/<pid>/fd. No
# `USER`: the command and sandbox-shim (Files.writeFile) run as the image's default user, root.
# setpriv is util-linux (Essential in Debian); the version call fails the build if it is missing.
RUN setpriv --version \
  && useradd --uid 10001 --user-group --home-dir /workspace --no-create-home --shell /usr/sbin/nologin sandbox \
  && mkdir /workspace \
  && chown sandbox:sandbox /workspace
WORKDIR /workspace
CMD ["sleep", "infinity"]
