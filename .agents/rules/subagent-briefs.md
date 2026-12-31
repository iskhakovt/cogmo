# Sub-agent briefs

Constraints to include in every sub-agent prompt. Each one exists because its
absence cost real work in this repo.

## Always state these

- **Verify the path before writing.** "Only edit files you have read first, and
  confirm the path you write matches the path you intended." No tooling catches a write over the wrong file.
- **Report a verdict before a fix.** "Establish whether the premise holds before
  changing anything. If it does not, change nothing and report the evidence."
  Roughly one finding in five does not survive contact with the code, and an
  agent told only to fix will fix something that was never broken.
- **Give the problem and its scale, not the guarantee.** Say what goes wrong, how
  often and over how much data, how often the fix will run, and what the owner
  would do by hand. Name a size at which the agent stops and reports. "Provably",
  "nothing may be lost" or a prescribed mechanism buys a large build.
- **Red before green.** "Add a regression test, and state explicitly that you
  confirmed it fails before your change and passes after." The single strongest
  predictor of a sub-agent's work landing without rework.
- **Name the gates, and their limits.** Give the exact commands to run — usually
  `pnpm typecheck && pnpm lint` plus the specific test files touched — and say
  which suites *not* to run.
- **Hands off shared bookkeeping.** "Do not touch git. Do not edit `todo.md`,
  `progress.md`, or `changelog.d/`." Parallel agents each editing the changelog
  produces conflicts.
- **Self-audit before reporting.** "Walk the `code` checklist in
  `.agents/skills/cogmo-review/reviewer.md` over your own diff (in Claude Code,
  run the `cogmo-reviewer` agent), and state each item in your report as
  compliant, n/a, or a violation with its justification." A builder that has
  checked its own work against the rules hands back fewer review rounds.

## Concurrency

- **Do not run the full suite while agents are working.** Several agents plus a
  full run produce `Hook timed out in 30000ms` failures in PGlite tests that pass
  in isolation. Scope each agent to its own files, and save the full run
  for after they report. The exception is the integration tier, where
  [testing.md](testing.md) requires a file to run alongside its noisiest peers —
  running one integration file alone hides the collisions that tier exists to
  surface. An agent that needs that should be told to run the peer set, or the
  run should wait until the agents are done.
- **Give each agent a disjoint file set.** Where that is impossible, run them
  sequentially or each in its own git worktree.
- **Never read an artefact an agent is still writing.** A grep that raced a
  fixture write once produced a confident and wrong "the fix didn't work".
  Wait until the agent has reported.

## Reading their reports

A sub-agent's conclusion is evidence, not a verdict. Check the load-bearing
claim yourself before acting on it, especially one that contradicts something
already shipped: a report can be right about a mechanism and wrong about its
consequence.

Before opening a PR, run the conformance review on it alongside a bug review;
before approving a design, run the design review ([AGENTS.md](../../AGENTS.md)
→ Verification).
