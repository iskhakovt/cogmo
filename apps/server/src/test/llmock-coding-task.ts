/**
 * llmock key normalizer for a coding task's CLI prompt: masks the task branch,
 * the git status's commit shas, the exit-plan reminder's plan-file sentence,
 * and the durations and object ids in the suite output a fix prompt quotes.
 * Why each differs per run: design/testing.md → Skill-Authoring Integration →
 * What runs and what replays. Under `src/` so it is tsc-checked; imported by
 * `test/llmock-setup.ts`.
 */
const TASK_BRANCH_RE =
  /\b(cogmo|draft)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
const RECENT_COMMITS_RE = /^Recent commits:\n(?:[0-9a-f]{7,40} .*(?:\n|$))+/gm;
const PLAN_FILE_LOCATED_RE = / The plan file is located at \S+ if you need to reference it\./g;
/** uv's `Installed 13 packages in 9ms`, and pytest's `4 failed in 0.31s` and `no tests ran in 0.01s`. */
const DURATION_RE =
  /\b((?:Resolved|Prepared|Installed|Audited) \d+ packages?|\d+ (?:passed|failed|errors?|skipped|warnings?)|no tests ran) in [\d.]+m?s\b/g;
/** Python's `<AsyncMock spec='Ctx' id='131263608348960'>` and `<Ctx object at 0x7f61a2b3c4d0>`. */
const MOCK_ID_RE = /(<\w*Mock\b[^<>\n]* id=')\d+(?='>)/g;
const ADDRESS_RE = /(<[^<>\n]* at )0x[0-9a-f]+(?=>)/g;

export function normalizeCodingTask(text: string): string {
  return text
    .replace(TASK_BRANCH_RE, "$1/[BRANCH]")
    .replace(PLAN_FILE_LOCATED_RE, "")
    .replace(DURATION_RE, "$1 in [TIME]")
    .replace(MOCK_ID_RE, "$1[ID]")
    .replace(ADDRESS_RE, "$1[ADDRESS]")
    .replace(RECENT_COMMITS_RE, (block) => block.replace(/^[0-9a-f]{7,40}(?= )/gm, "[SHA]"));
}
