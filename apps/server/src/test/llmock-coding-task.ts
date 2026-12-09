/**
 * llmock key normalizer for a coding task's CLI prompt: masks the task branch,
 * the git status's commit shas and the exit-plan reminder's plan-file
 * sentence. Why each differs per run: design/testing.md → Skill-Authoring
 * Integration → What runs and what replays. Under `src/` so it is
 * tsc-checked; imported by `test/llmock-setup.ts`.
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
