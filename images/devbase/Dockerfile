# syntax=docker/dockerfile:1
# check=skip=InvalidDefaultArgInFrom
#
# cogmo-devbase — base task-container image for coding-delegation.
#
# Built and published as the `devbase` target of `/docker-bake.hcl` by
# .github/workflows/publish.yml at every cogmo release. Tag tracks the
# cogmo app version, so `cogmo:1.46.0` always pairs with
# `cogmo-devbase:1.46.0`. See design/coding-delegation.md → "Base Image"
# for the full contract.
#
# Today's image ships what plan-only Claude Code flows need plus the uv
# toolchain a skills-repo task's verify relies on (`.cogmo/prepare` writes a
# `requirements.lock` byte-identical to what `cogmo-skills` resolves at
# register time, and `.cogmo/verify` runs the checks):
#   - Node 26 + pnpm + git + fd + jq + curl
#   - @anthropic-ai/claude-code (pinned)
#   - ssh-keygen 10.6 or later, from Debian's backports
#   - Python 3.14 (Ubuntu's, no pip) + uv (pinned to match cogmo-skills)
#   - Non-root user `vscode` (UID 1000) inherited from the devcontainers base.
#
# Codex CLI and Go/Rust toolchains are deferred to whenever real verify
# commands need them.

# Toolchain versions come from docker-bake.hcl alone. No ARG carries a
# default, so a build outside bake fails at the uv FROM below, and each
# install expands its version with `:?` because npm reads an empty one as
# `latest`.
#
# uv and pnpm come in as stages copied from their official images. ARGs in a
# FROM need global scope, so they precede the first one. uv is shared with
# cogmo-skills.
ARG UV_VERSION
ARG UV_DIGEST
ARG PNPM_VERSION
ARG PNPM_DIGEST
FROM ghcr.io/astral-sh/uv:${UV_VERSION}@${UV_DIGEST} AS uv
FROM ghcr.io/pnpm/pnpm:${PNPM_VERSION}@${PNPM_DIGEST} AS pnpm

# `ssh-keygen` for commit signing: Ubuntu 26.04's OpenSSH is 10.2, and the
# `ssh-mldsa44-ed25519` key type takes 10.6. Debian's backport is built against
# an older glibc and the same OpenSSL 3.5, so its binary runs on Ubuntu.
FROM mirror.gcr.io/library/debian:trixie-20261218-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS openssh
RUN echo 'deb http://deb.debian.org/debian trixie-backports main' > /etc/apt/sources.list.d/backports.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends -t trixie-backports openssh-client

# The full version, so Dependabot offers newer ones. A tag that never
# changes gets only digest PRs, and closing one blocks the rest until it is
# reopened.
FROM mcr.microsoft.com/devcontainers/base:3.0.14-ubuntu26.04@sha256:e15941f70f26542ef9b0ef4bb64f88b8ecdfe8c3372e730ab6e405792805e742

# Make `RUN ... | ...` fail when any element of the pipe fails. The
# nodesource install (`curl ... | bash -`) below silently succeeds on a
# truncated curl without this.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG NPM_VERSION
ARG PNPM_VERSION
ARG CLAUDE_CODE_VERSION

# devcontainers/base ships git, curl and jq. `fd` is Ubuntu's `fd-find`, whose
# binary is named `fdfind`.
#
# `apt-get upgrade` applies Ubuntu security updates that landed after the
# upstream rebuild — the devcontainers base image trails published USN
# advisories by days to weeks and accumulates a large CVE surface between
# rebuilds. Hadolint's DL3005 disagrees with this on the premise
# that maintainers keep base images patched; in practice they don't, and
# this image runs inside sandbox containers where every patch we can apply
# at build time tightens the userland surface.
#
# `pebble`, a service manager nothing here runs, is in Ubuntu's base image
# outside any package, so no upgrade patches the Go it is built with.
# hadolint ignore=DL3005
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends fd-find python3 \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && rm -f /usr/bin/pebble

# Node 26 LTS via NodeSource. Upgrade npm past the bundled version — its
# bundled deps (picomatch / ip-address / brace-expansion) lag upstream and
# show up as image CVEs.
RUN curl -fsSL https://deb.nodesource.com/setup_26.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "npm@${NPM_VERSION:?}" \
 && npm cache clean --force

# pnpm is a native executable, plus the `dist/` it reads beside the resolved
# executable (its bundled node-gyp). `pnpx` and `pnx` are `pnpm dlx`. A symlink
# to the binary runs plain `pnpm`, so each is a script. A tag beside a digest
# is ignored, so the version check catches a PNPM_VERSION bumped without
# PNPM_DIGEST.
COPY --from=pnpm --chown=root:root /opt/pnpm /opt/pnpm
RUN ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm \
 && ln -s /opt/pnpm/pnpm /usr/local/bin/pn \
 && for alias in pnpx pnx; do \
      printf '#!/bin/sh\nexec /opt/pnpm/pnpm dlx "$@"\n' > "/usr/local/bin/$alias" \
      && chmod 755 "/usr/local/bin/$alias"; \
    done \
 && test "$(pnpm --version)" = "${PNPM_VERSION:?}"

# Claude Code CLI. npm blocks install scripts unless the package is named in
# `--allow-scripts`, independently of `ignore-scripts`. Claude Code ships a
# thin JS wrapper plus a per-platform native binary as an optional dependency,
# and its postinstall is what puts that binary in place — without the
# allowlist the install "succeeds" and `claude` then fails at runtime with
# "native binary not installed". Naming the one package we intend to trust
# keeps the default deny for everything else in the tree.
RUN npm install -g --allow-scripts=@anthropic-ai/claude-code "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION:?}" \
 && claude --version \
 && npm cache clean --force

# uv — shared pin with cogmo-skills so `.cogmo/prepare` writes
# lockfiles byte-identical to what cogmo-skills re-resolves at register time.
COPY --from=uv /uv /uvx /usr/local/bin/

# Ahead of Ubuntu's on PATH, and the one program git signs with. The build
# fails here if the binary stops running on this base.
COPY --from=openssh /usr/bin/ssh-keygen /usr/local/bin/ssh-keygen
RUN ssh-keygen -q -t mldsa44-ed25519 -N '' -f /tmp/probe \
 && rm /tmp/probe /tmp/probe.pub

# Drop privileges. Cogmo's supervisor mounts the worktree at /workspace and
# always overrides Entrypoint/Cmd at create-container time, so we leave the
# image's default entrypoint alone (devcontainers/base provides one suitable
# for `docker run` smoke tests).
USER vscode
WORKDIR /workspace
