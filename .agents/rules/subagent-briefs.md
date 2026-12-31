# Sub-agent briefs

Constraints to include in every sub-agent prompt. Each one exists because its
absence cost real work in this repo.

## Always state these

- **Verify the path before writing.** "Only edit files you have read first, and
  confirm the path you write matches the path you intended." An agent generating
  content for one module once wrote it over a different module's file, taking it
  from 875 lines to 176. Nothing in the tooling catches that; the instruction
  does.
- **Report a verdict before a fix.** "Establish whether the premise holds before
  changing anything. If it does not, change nothing and report the evidence."
  Roughly one finding in five does not survive contact with the code, and an
  agent told only to fix will fix something that was never broken.
- **Give the problem and its scale, not a mechanism.** How often it occurs and
  how large a fix it is worth. An agent that needs more stops and reports.
- **Red before green.** "Add a regression test, and state explicitly that you
  confirmed it fails before your change and passes after." The single strongest
  predictor of a sub-agent's work landing without rework.
- **Name the gates, and their limits.** Give the exact commands to run — usually
  `pnpm typecheck && pnpm lint` plus the specific test files touched — and say
  which suites *not* to run.
- **Hands off shared bookkeeping.** "Do not touch git. Do not edit `todo.md`,
  `progress.md`, or `changelog.d/`." Parallel agents each editing the changelog
  produces conflicts; the orchestrator owns those files.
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
claim yourself before acting on it — especially one that contradicts something
already shipped. In this repo an agent's report has been right about a mechanism
and wrong about its consequence, and an unverified claim repeated from a review
put a wrong number in a changelog.

Before opening a PR, run the conformance review on it alongside a bug review;
before approving a design, run the design review ([AGENTS.md](../../AGENTS.md)
→ Verification).
