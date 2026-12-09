/**
 * llmock key normalizer for a coding task's CLI prompt (design/testing.md →
 * Skill-Authoring Integration): the task branch, `cogmo/` and the first 12
 * hex digits of the task's UUIDv7, which the plan prompt and the CLI's git
 * status name, becomes `cogmo/[BRANCH]`, and the short shas under the git
 * status's `Recent commits:`, which a commit's timestamps change from run to
 * run, become `[SHA]`. The exit-plan reminder names the plan file only when
 * it exists, and a replayed `Write` targets the recording's plan file, not
 * the one the replay's random slug names, so that sentence is dropped. Under
 * `src/` so it is tsc-checked; imported by `test/llmock-setup.ts`.
 */
const TASK_BRANCH_RE = /\bcogmo\/[0-9a-f]{12}\b/g;
const RECENT_COMMITS_RE = /^Recent commits:\n(?:[0-9a-f]{7,40} .*(?:\n|$))+/gm;
const PLAN_FILE_LOCATED_RE = / The plan file is located at \S+ if you need to reference it\./g;

export function normalizeCodingTask(text: string): string {
  return text
    .replace(TASK_BRANCH_RE, "cogmo/[BRANCH]")
    .replace(PLAN_FILE_LOCATED_RE, "")
    .replace(RECENT_COMMITS_RE, (block) => block.replace(/^[0-9a-f]{7,40}(?= )/gm, "[SHA]"));
}
