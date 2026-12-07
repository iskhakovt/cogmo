# Build through docker-bake.hcl, which supplies every ARG here. pnpm comes from
# its official image, pinned there. ARGs in a FROM need global scope.
ARG PNPM_VERSION
ARG PNPM_DIGEST
FROM ghcr.io/pnpm/pnpm:${PNPM_VERSION}@${PNPM_DIGEST} AS pnpm

FROM mirror.gcr.io/library/node:26-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39 AS base

FROM base AS build
WORKDIR /app
# All of /opt/pnpm, since pnpm reads its bundled `dist/` beside the executable.
COPY --from=pnpm /opt/pnpm /opt/pnpm
RUN ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm
# Root workspace manifest + every member package.json must be present before
# the frozen install so pnpm can resolve the workspace lockfile.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/connector-proto/package.json packages/connector-proto/
# `pmOnFail: ignore` lets pnpm run whatever version it is, so the install first
# checks it against packageManager.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    have="pnpm@$(pnpm --version)" \
 && want="$(node -p "require('./package.json').packageManager.split('+')[0]")" \
 && if [ "$have" != "$want" ]; then echo "$have does not match packageManager $want" >&2; exit 1; fi \
 && pnpm install --frozen-lockfile
COPY apps/server/tsconfig.json apps/server/tsup.config.ts apps/server/
COPY apps/server/src/ apps/server/src/
COPY apps/server/migrations/ apps/server/migrations/
COPY apps/server/vendor/ apps/server/vendor/
COPY apps/server/data/ apps/server/data/
# Workspace packages the backend bundles from source (tsup `noExternal`).
COPY packages/contracts/ packages/contracts/
COPY packages/connector-proto/ packages/connector-proto/
# The skills' ctx package, which the wasm child bundle embeds.
COPY images/skills/src/cogmo_ctx/ images/skills/src/cogmo_ctx/
# Build-time guard: the resolver's LiteLLM snapshot loader expects this
# file at the deploy root. Failing here is louder than silently falling
# back to the conservative default (128k/4k) for every model in prod.
RUN test -s apps/server/data/litellm-models.json
# Build only the backend package explicitly — don't depend on the root
# `build` proxy script, so the image build can't break if that script later
# fans out to workspace members (e.g. apps/web) whose source isn't COPYed here.
RUN pnpm --filter cogmo build
# Optional dependencies stay: sharp's libvips binaries ship as optional platform
# packages (`@img/sharp-<platform>`, `@img/sharp-libvips-<platform>`), resolved for
# the platform this stage runs on, and without them sharp fails to load. The
# devDependency peers (TypeScript, PGlite) stay out under `--prod`. The optional
# extras that come with them are inert: inngest's react peer, neverthrow's stray
# rollup binary, and ssh2's cpu-features, which `allowBuilds` leaves unbuilt.
#
# inngest's `sandbox-tool/` holds `inngest-tool`, a static Go binary its
# sandbox feature uploads into an Inngest Cloud sandbox for program shims.
# Cogmo doesn't use the feature, so the binary goes, and with it the Go CVEs
# image scans report against it; without it the SDK refuses only program
# shims. The `rm` fails the build once inngest stops shipping the directory,
# so the line goes then.
#
# `prune-deploy.ts` then drops what the Temporal SDK ships for building rather
# than running: the native core bridge's other platforms and Rust source, and
# the webpack/SWC toolchain `bundleWorkflowCode` loads. The build above wrote
# the workflow bundle into `dist/`, so the worker never bundles.
# `check-deploy.mjs` then loads the pruned tree the way the image runs it, the
# worker replaying recorded histories and the server's imports, and fails the
# build if anything it kept can't resolve.
COPY apps/server/scripts/prune-deploy.ts apps/server/scripts/check-deploy.mjs apps/server/scripts/
COPY apps/server/test/fixtures/temporal/ apps/server/test/fixtures/temporal/
RUN pnpm --filter cogmo deploy --prod /deploy \
 && rm -r /deploy/node_modules/.pnpm/inngest@*/node_modules/inngest/sandbox-tool \
 && pnpm --filter cogmo exec tsx scripts/prune-deploy.ts /deploy \
 && cp apps/server/scripts/check-deploy.mjs /deploy/
WORKDIR /deploy
RUN node check-deploy.mjs /app/apps/server/test/fixtures/temporal/*.history.json \
 && rm check-deploy.mjs
WORKDIR /app

# Build the SPA last. Docker invalidates layers forward, so this keeps an
# SPA-source edit from busting the expensive server build above. A server-source
# edit does re-run this Vite build (~200ms) — the cheap side to leave exposed.
# `pnpm deploy` bundles only the cogmo package, so the dist is COPYed into the
# runtime stage separately below; it lands at /app/apps/web/dist (WEB_STATIC_ROOT).
COPY apps/web/index.html apps/web/vite.config.ts apps/web/tsconfig.json apps/web/
COPY apps/web/src/ apps/web/src/
RUN pnpm --filter web build

FROM base
ENV NODE_ENV=production
# sharp's recommendation on glibc without jemalloc: fewer malloc arenas, less fragmentation.
ENV MALLOC_ARENA_MAX=2
WORKDIR /app

# git is required at runtime by `bootstrapSkillsRepo` (`git init --bare`) and
# every operation in `src/skills/git-ops.ts` (rev-parse, show, update-ref,
# merge-base). `ca-certificates` is required for `git clone` over HTTPS in
# `transport.repos.cloneAndAdd` (otherwise: "server certificate verification
# failed. CAfile: none"); `openssh-client` is required for `git@host:` SSH
# remotes in the same path. The `node` user (UID 1000) ships in the base image;
# bind-mounted state directories from the host must be chowned 1000:1000 to match.
#
# `apt-get upgrade` applies Debian security updates that landed after the
# base-image rebuild. Hadolint's DL3005 advises against this on the
# premise that base maintainers keep up — in practice the base image trails
# Debian security advisories by days to weeks, and the resulting CVE gap
# in our published image is real. See trivy scan output on prior builds.
# hadolint ignore=DL3005
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends \
    ca-certificates \
    git \
    openssh-client \
 && rm -rf /var/lib/apt/lists/* \
           /usr/local/lib/node_modules/npm \
           /usr/local/bin/npm /usr/local/bin/npx \
 && mkdir -p /var/lib/cogmo/skills /var/lib/cogmo/repos /var/lib/cogmo/worktrees /var/lib/cogmo/askpass /var/lib/cogmo/sockets \
 && git init --bare /var/lib/cogmo/skills \
 && chown -R node:node /var/lib/cogmo

USER node
COPY --from=build --chown=node:node /deploy .
# The Vite SPA sirv serves from WEB_STATIC_ROOT (default ./apps/web/dist, relative
# to this WORKDIR). `pnpm deploy` doesn't carry it, so copy the build output here.
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist

# The skills repo toolchain the boot commits (design/skills.md → The skills
# repo toolchain), under `images/skills/` as in the source tree, so
# `loadReleaseToolchain` finds it the same way there. Root-owned: read-only to
# the app.
COPY images/skills/toolchain/ ./images/skills/toolchain/
COPY images/skills/src/cogmo_ctx/ ./images/skills/src/cogmo_ctx/

ARG VERSION
ENV VERSION=$VERSION

# web UI + health endpoint
EXPOSE 9090
ENTRYPOINT ["node", "--import", "./dist/otel.js", "dist/main.js"]
CMD ["serve"]
