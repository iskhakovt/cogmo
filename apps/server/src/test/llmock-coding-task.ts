/**
 * llmock key normalizer for a coding task's CLI prompt: masks the task branch,
 * the git status's commit shas, the exit-plan reminder's plan-file sentence,
 * and the durations, object ids and stream order in the suite output a fix prompt quotes.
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
/**
 * pytest's account of a test file that isn't there: the error goes to stderr
 * and the summary to stdout, so the two arrive in either order and their
 * newlines anywhere.
 */
const MISSING_TEST_FILE_RE =
  /\n*(?:(ERROR: file or directory not found: \S+?\.py)\n*(no tests ran in [\d.]+m?s)|(no tests ran in [\d.]+m?s)\n*(ERROR: file or directory not found: \S+?\.py))\n*/g;
/** One skill's part of the skills repo's `.cogmo/verify` output, from its first heading to the next skill's or the verdict. */
const VERIFY_SKILL_RE = /^verify: (\S+): \w+\n(?:(?!^verify: (?!\1: ))[\s\S])*/gm;
/** How pyrefly ends: ` INFO 1 error (2 suppressed)`, or no file to check. */
const PYREFLY_OUTCOME_RE =
  /(?: INFO [\d,]+ (?:error|diagnostic)s?(?: \([^()\n]*\))?|No Python files matched pattern `[^`\n]*`)\n/g;
const PYREFLY_HEADING_RE = /^verify: \S+: pyrefly\n/m;
/** pytest's missing-file error ahead of the pytest heading. */
const EARLY_MISSING_FILE_RE =
  /(ERROR: file or directory not found: \S+?\.py\n{1,2})([\s\S]*?^verify: \S+: pytest\n)/m;
/** Python's `<AsyncMock spec='Ctx' id='131263608348960'>` and `<Ctx object at 0x7f61a2b3c4d0>`. */
const MOCK_ID_RE = /(<\w*Mock\b[^<>\n]* id=')\d+(?='>)/g;
const ADDRESS_RE = /(<[^<>\n]* at )0x[0-9a-f]+(?=>)/g;

export function normalizeCodingTask(text: string): string {
  return text
    .replace(TASK_BRANCH_RE, "$1/[BRANCH]")
    .replace(PLAN_FILE_LOCATED_RE, "")
    .replace(VERIFY_SKILL_RE, placeStderr)
    .replace(MISSING_TEST_FILE_RE, "\n$1$4\n$2$3\n")
    .replace(DURATION_RE, "$1 in [TIME]")
    .replace(MOCK_ID_RE, "$1[ID]")
    .replace(ADDRESS_RE, "$1[ADDRESS]")
    .replace(RECENT_COMMITS_RE, (block) => block.replace(/^[0-9a-f]{7,40}(?= )/gm, "[SHA]"));
}

/**
 * Put what pyrefly and pytest write to stderr under their own headings. The
 * headings and the rest of the reports go to stdout, so a stderr line can land
 * before its heading, after a later one or inside a line. Each is written
 * whole, newline included, so taking it out restores the stdout text. Test
 * output can hold a line like pyrefly's: with two, neither moves, since which
 * is pyrefly's is unknown. Output cut to its cap may have lost the heading,
 * and then nothing moves either.
 */
function placeStderr(section: string): string {
  const placed = section.replace(EARLY_MISSING_FILE_RE, "$2$1");
  const [outcome, ...others] = placed.match(PYREFLY_OUTCOME_RE) ?? [];
  if (outcome === undefined || others.length > 0 || !PYREFLY_HEADING_RE.test(placed)) return placed;
  return placed
    .replace(outcome, "")
    .replace(PYREFLY_HEADING_RE, (heading) => `${heading}${outcome}`);
}
