// Bake definition for the three Cogmo-owned container images, plus two local
// test images, `cogmo-e2e` and `skills-mutation`.
//
//   - cogmo          — the runtime app image
//   - cogmo-devbase  — task base image for coding-delegation
//   - cogmo-skills   — task base image for container-tier skills
//
// All three release together at the same `VERSION` (semver from
// semantic-release / dunamai). The runtime app baked from `cogmo:1.46.0`
// pulls `cogmo-devbase:1.46.0` and `cogmo-skills:1.46.0`. This keeps the
// "which image goes with which app build" question out of the deployment
// model — the answer is always "the same version".
//
// Build pipeline:
//   - publish.yml on release: VERSION=<dunamai>. Each target is built on a
//     native runner per platform and pushed by digest; the merge job applies
//     the tags (semver + `latest`). For devbase and skills, `metadata-action`
//     emits a bake-file of OCI labels that bake-action layers on the `*-meta`
//     targets below.
//   - container-e2e.yml: VERSION=test, --load skills and devbase, on an amd64
//     and an arm64 runner.
//   - Local: `docker buildx bake --load skills` builds for this machine's
//     platform with default tag :dev. For cogmo, bake `cogmo-e2e` (native
//     platform, no GHA cache).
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
  default = "0.14.0"
}
variable "UV_DIGEST" {
  default = "sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f"
}
// Match package.json packageManager. The digest is ghcr.io/pnpm/pnpm's
// index for that version.
variable "PNPM_VERSION" {
  default = "12.30.1"
}
variable "PNPM_DIGEST" {
  default = "sha256:3124aecab7198bf53e203bad0cb9bb21e07840bffaad6482737bc7ec28c4a448"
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
  default = "2.1.358"
}

// Default group builds every image. The workflows name their targets.
group "default" {
  targets = ["cogmo", "devbase", "skills"]
}

// Per-image meta targets. publish.yml's `metadata-action` calls emit a JSON
// bake-file that adds OCI labels to `devbase-meta` and `skills-meta`, and it
// clears these tags, since it pushes by digest. Workflows without
// metadata-action (PR check, Container E2E, local) use the tags.
target "cogmo-meta" {
  tags = ["${REGISTRY}/cogmo:${VERSION}"]
}
target "devbase-meta" {
  tags = ["${REGISTRY}/cogmo-devbase:${VERSION}"]
}
target "skills-meta" {
  tags = ["${REGISTRY}/cogmo-skills:${VERSION}"]
}

// This machine's architecture (`amd64`, `arm64`), which names the cache scope
// of devbase and skills: one scope per platform, as for cogmo below.
variable "LOCAL_ARCH" {
  default = split("/", BAKE_LOCAL_PLATFORM)[1]
}

// Build inputs for the runtime app image, shared by the release target and
// the local e2e one so there is a single answer to "what goes into this
// image". Everything that differs between the two — tags, platforms, cache —
// stays out of here.
target "_cogmo-build" {
  context    = "."
  dockerfile = "images/cogmo/Dockerfile"
  args = {
    VERSION      = "${VERSION}"
    PNPM_VERSION = "${PNPM_VERSION}"
    PNPM_DIGEST  = "${PNPM_DIGEST}"
  }
}

target "cogmo" {
  inherits = ["cogmo-meta", "_cogmo-build"]
  // Every image is published for both platforms, so ARM hosts (Graviton,
  // Ampere, Hetzner CAX, Apple Silicon) pull a native one.
  platforms = ["linux/amd64", "linux/arm64"]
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

// devbase and skills set no `platforms`, so bake builds the one of the machine
// it runs on: `--load` takes a single platform, and the workflows run them on a
// native runner per platform.
target "devbase" {
  inherits   = ["devbase-meta"]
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
  cache-from = ["type=gha,scope=devbase-${LOCAL_ARCH}"]
  cache-to   = ["type=gha,scope=devbase-${LOCAL_ARCH},mode=max"]
}

// Build inputs for the skills image, shared by the release target and the
// local mutation one, as `_cogmo-build` is for cogmo. Bake resolves
// `dockerfile` against the context.
target "_skills-build" {
  context    = "./packages/skills-runtime"
  dockerfile = "../../images/skills/Dockerfile"
  args = {
    UV_VERSION = "${UV_VERSION}"
    UV_DIGEST  = "${UV_DIGEST}"
    // The release the image's toolchain belongs to, which register's CPython
    // checks report (design/skills-deploy.md → Register-time CPython checks).
    VERSION = "${VERSION}"
  }
}

target "skills" {
  inherits   = ["_skills-build", "skills-meta"]
  cache-from = ["type=gha,scope=skills-${LOCAL_ARCH}"]
  cache-to   = ["type=gha,scope=skills-${LOCAL_ARCH},mode=max"]
}

// The skills runtime's mutation testing, run by hand through
// `pnpm test:mutation:skills` (design/testing.md → Mutation Testing), which
// sets its tag: one native platform, no GHA cache, never pushed.
target "skills-mutation" {
  inherits  = ["_skills-build"]
  target    = "mutation"
  platforms = [BAKE_LOCAL_PLATFORM]
}
