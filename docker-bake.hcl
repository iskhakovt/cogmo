// Bake definition for the three Cogmo-owned container images, plus two local
// test images, `cogmo-e2e` and `skills-mutation`.
//
//   - cogmo          — the runtime app image (root Dockerfile)
//   - cogmo-devbase  — task base image for coding-delegation
//   - cogmo-skills   — task base image for tier-2 sysbox skills
//
// All three release together at the same `VERSION` (semver from
// semantic-release / dunamai). The runtime app baked from `cogmo:1.46.0`
// pulls `cogmo-devbase:1.46.0` and `cogmo-skills:1.46.0`. This keeps the
// "which image goes with which app build" question out of the deployment
// model — the answer is always "the same version".
//
// Build pipeline:
//   - publish.yml on release: VERSION=<dunamai>. Three `metadata-action`
//     calls (one per image) emit per-target bake-files with `tags` (semver
//     + `latest`) + OCI labels; bake-action layers them on top of this
//     file, so the empty `*-meta` stubs below populate at runtime.
//   - sysbox-e2e.yml: VERSION=test, --load skills. No platform override
//     needed (skills is already amd64-only by default).
//   - Local: `docker buildx bake skills` builds with default tag :dev.
//     For cogmo, bake `cogmo-e2e` (native platform, no GHA cache).
//
// Local-dev convention: the runtime defaults to `cogmo-{devbase,skills}:latest`
// when `process.env.VERSION` is unset (publish.yml pushes `:latest` alongside
// each release semver via metadata-action). Devs iterating on a Dockerfile
// override the runtime env (`COGMO_SKILLS_IMAGE=cogmo-skills:dev`) and bake
// the matching tag here.

variable "REGISTRY" {
  default = "ghcr.io/iskhakovt"
}

variable "VERSION" {
  default = "dev"
}

// Toolchain versions, bumped by hand, and their only copy: the Dockerfiles
// declare these ARGs without defaults. Base-image FROM digests stay literal in
// each Dockerfile for Dependabot. uv is shared by devbase + skills.
variable "UV_VERSION" {
  default = "0.13.12"
}
variable "UV_DIGEST" {
  default = "sha256:9a080616fc96583cc7014041433121eec66b0e00d255a25b4d9ba81397716fbb"
}
// Match package.json packageManager. The digest is ghcr.io/pnpm/pnpm's
// index for that version.
variable "PNPM_VERSION" {
  default = "12.26.0"
}
variable "PNPM_DIGEST" {
  default = "sha256:a786cedd8eb12b4952d107fc1fd803b1f5dbd09bbe6b3ff324bdbabcb582e842"
}
variable "NPM_VERSION" {
  default = "12.2.3"
}
// Coupled to the claude.ts stream-json parser — bump with it, and check the
// CLI still exits at its `result` with a background command left running
// (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS); no replay shows that. Tracks the
// `stable` dist-tag, not `latest`: `latest` and `next` are the same build,
// so following it puts the sandbox CLI ahead of the stable rollout. It goes
// ahead of `stable` only for a model the stable build doesn't know: the 5.6
// models need 2.1.354.
variable "CLAUDE_CODE_VERSION" {
  default = "2.1.355"
}

// Default group builds every image — used by publish.yml on release.
// Per-image targeting (`--targets skills`) is for the sysbox-e2e
// build→test loop.
group "default" {
  targets = ["cogmo", "devbase", "skills"]
}

// Per-image meta targets. publish.yml's three `metadata-action` calls each
// emit a JSON bake-file that redefines the corresponding `*-meta` with
// release tags + OCI labels; bake-action layers them on top of this file.
// Workflows without metadata-action (PR check, sysbox-e2e, local) fall
// through to these in-file fallback tags.
target "cogmo-meta" {
  tags = ["${REGISTRY}/cogmo:${VERSION}"]
}
target "devbase-meta" {
  tags = ["${REGISTRY}/cogmo-devbase:${VERSION}"]
}
target "skills-meta" {
  tags = ["${REGISTRY}/cogmo-skills:${VERSION}"]
}

target "_common" {
  // Multi-arch is the production default. Apple Silicon dev machines plus
  // Graviton / Ampere / Hetzner CAX cloud consumers all pull the right
  // layer transparently. devbase and skills override to amd64-only below
  // because sysbox itself is amd64-only today; flip when sysbox grows
  // arm64 support.
  platforms = ["linux/amd64", "linux/arm64"]
}

// Build inputs for the runtime app image, shared by the release target and
// the local e2e one so there is a single answer to "what goes into this
// image". Everything that differs between the two — tags, platforms, cache —
// stays out of here.
target "_cogmo-build" {
  context    = "."
  dockerfile = "Dockerfile"
  args = {
    VERSION      = "${VERSION}"
    PNPM_VERSION = "${PNPM_VERSION}"
    PNPM_DIGEST  = "${PNPM_DIGEST}"
  }
}

target "cogmo" {
  inherits = ["_common", "cogmo-meta", "_cogmo-build"]
  // Per-platform cache scopes — single buildx invocation on a single
  // runner needs split scopes to avoid moby/buildkit#2758 (last platform's
  // cache manifest overwrites the first's, so subsequent runs cache-miss).
  // Workflows that override platform must override these in lockstep so an
  // amd64-only build doesn't write amd64 layers into the arm64 scope.
  cache-from = [
    "type=gha,scope=cogmo-amd64",
    "type=gha,scope=cogmo-arm64",
  ]
  cache-to = [
    "type=gha,scope=cogmo-amd64,mode=max",
    "type=gha,scope=cogmo-arm64,mode=max",
  ]
}

// Local e2e image. The e2e tier builds this when `E2E_IMAGE` is unset; CI
// bakes `cogmo` and hands the tag over instead, so this target belongs to
// local runs, deploy.md's local build included. It inherits the build inputs rather than the `cogmo` target,
// which keeps the GHA cache attributes out — that backend wants an Actions
// runtime token that exists only inside a workflow.
//
// One native platform, because `--load` imports into the daemon's image
// store and that holds a single platform per tag. `BAKE_LOCAL_PLATFORM`
// resolves to whichever the machine running bake is, so an Apple Silicon or
// Ampere box takes this path without an amd64 hardcoded into it.
target "cogmo-e2e" {
  inherits  = ["_cogmo-build"]
  tags      = ["cogmo-e2e:latest"]
  platforms = [BAKE_LOCAL_PLATFORM]
}

target "devbase" {
  inherits   = ["_common", "devbase-meta"]
  context    = "./images/devbase"
  dockerfile = "Dockerfile"
  args = {
    NPM_VERSION         = "${NPM_VERSION}"
    PNPM_VERSION        = "${PNPM_VERSION}"
    PNPM_DIGEST         = "${PNPM_DIGEST}"
    CLAUDE_CODE_VERSION = "${CLAUDE_CODE_VERSION}"
    UV_VERSION          = "${UV_VERSION}"
    UV_DIGEST           = "${UV_DIGEST}"
  }
  // Sysbox amd64-only today — see _common comment. Single-platform cache
  // scope matches the platform.
  platforms  = ["linux/amd64"]
  cache-from = ["type=gha,scope=devbase-amd64"]
  cache-to   = ["type=gha,scope=devbase-amd64,mode=max"]
}

// Build inputs for the skills image, shared by the release target and the
// local mutation one, as `_cogmo-build` is for cogmo.
target "_skills-build" {
  context    = "./images/skills"
  dockerfile = "Dockerfile"
  args = {
    UV_VERSION = "${UV_VERSION}"
    UV_DIGEST  = "${UV_DIGEST}"
    // The release the image's toolchain belongs to, which register's CPython
    // checks report (design/skills.md → Register-time CPython checks).
    VERSION = "${VERSION}"
  }
}

target "skills" {
  inherits   = ["_common", "_skills-build", "skills-meta"]
  platforms  = ["linux/amd64"]
  cache-from = ["type=gha,scope=skills-amd64"]
  cache-to   = ["type=gha,scope=skills-amd64,mode=max"]
}

// The skills runtime's mutation testing, run by hand through
// `pnpm test:mutation:skills` (design/testing.md → Mutation Testing), which
// sets its tag: one native platform, no GHA cache, never pushed.
target "skills-mutation" {
  inherits  = ["_skills-build"]
  target    = "mutation"
  platforms = [BAKE_LOCAL_PLATFORM]
}
