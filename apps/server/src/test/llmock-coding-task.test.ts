import { describe, expect, it } from "vitest";
import { normalizeCodingTask } from "./llmock-coding-task.js";

/** The git status block the Claude CLI puts in its first prompt. */
function gitStatus(branch: string, commits: ReadonlyArray<string>): string {
  return [
    "# gitStatus",
    `Current branch: ${branch}`,
    "",
    "Main branch (you will usually use this for PRs): main",
    "",
    "Status:",
    "(clean)",
    "",
    "Recent commits:",
    ...commits,
    "",
    "Claude Code attached this context automatically.",
  ].join("\n");
}

const TASK_A = "019e5000-abcd-7000-8000-000000000001";
const TASK_B = "019f1234-5678-7000-8000-000000000002";

describe("normalizeCodingTask", () => {
  it("keys two tasks' git status the same when only their ids and commit times differ", () => {
    const a = gitStatus(`cogmo/${TASK_A}`, ["72bfa7a skills: toolchain", "e3a1f09 empty main"]);
    const b = gitStatus(`cogmo/${TASK_B}`, ["0c4d2b1 skills: toolchain", "9910aa2 empty main"]);
    expect(normalizeCodingTask(a)).toBe(normalizeCodingTask(b));
    expect(normalizeCodingTask(a)).toContain("Current branch: cogmo/[BRANCH]");
    expect(normalizeCodingTask(a)).toContain(
      "Recent commits:\n[SHA] skills: toolchain\n[SHA] empty main\n",
    );
  });

  it("keeps commit subjects, so a different history still misses", () => {
    const a = gitStatus(`cogmo/${TASK_A}`, ["72bfa7a skills: toolchain"]);
    const b = gitStatus(`cogmo/${TASK_A}`, ["72bfa7a skills: layout"]);
    expect(normalizeCodingTask(a)).not.toBe(normalizeCodingTask(b));
  });

  it.each(["cogmo", "draft"])("names a %s/ branch in the plan prompt the same way", (prefix) => {
    expect(normalizeCodingTask(`- Current branch: ${prefix}/${TASK_A}. Already created`)).toBe(
      `- Current branch: ${prefix}/[BRANCH]. Already created`,
    );
  });

  it("leaves hex runs outside the commit list and non-task branches alone", () => {
    const text = `sha 72bfa7a in prose; branch cogmo/cli-integration; feature/${TASK_A}`;
    expect(normalizeCodingTask(text)).toBe(text);
  });

  it("keys the exit-plan reminder the same whether or not the plan file exists", () => {
    const head = "You have exited plan mode. You can now make edits, run tools, and take actions.";
    const withFile = `${head} The plan file is located at /home/vscode/.claude/plans/task-[SLUG].md if you need to reference it.\n</system-reminder>`;
    const without = `${head}\n</system-reminder>`;
    expect(normalizeCodingTask(withFile)).toBe(normalizeCodingTask(without));
  });

  it("keys a fix prompt the same when only the suite's durations and object ids differ", () => {
    const output = (ms: string, id: string, address: string, s: string) =>
      `Installed 13 packages in ${ms}\n<AsyncMock spec='Ctx' id='${id}'>\n<object at ${address}>\n4 failed, 1 passed in ${s}`;
    const a = normalizeCodingTask(output("9ms", "131263608348960", "0x7f61a2b3c4d0", "0.31s"));
    expect(a).toBe(normalizeCodingTask(output("1.02s", "9912", "0x55d0", "12.40s")));
    expect(a).toBe(
      "Installed 13 packages in [TIME]\n<AsyncMock spec='Ctx' id='[ID]'>\n<object at [ADDRESS]>\n4 failed, 1 passed in [TIME]",
    );
  });

  it("keys a fix prompt the same when only the time to find no tests differs", () => {
    expect(normalizeCodingTask("no tests ran in 0.00s")).toBe(
      normalizeCodingTask("no tests ran in 1.25s"),
    );
  });

  it("keys a missing test file the same whichever of pytest's streams arrives first", () => {
    const error = "ERROR: file or directory not found: skills/a/test_skill.py";
    const keys = [
      `pytest\n${error}\n\n\nno tests ran in 0.00s\nverify: a failed`,
      `pytest\n\nno tests ran in 0.01s\n${error}\n\nverify: a failed`,
      `pytest\n\nno tests ran in 0.01s${error}\n\n\nverify: a failed`,
      `pytest\n${error}no tests ran in 0.01s\n\nverify: a failed`,
    ].map(normalizeCodingTask);

    expect(new Set(keys)).toEqual(
      new Set([`pytest\n${error}\nno tests ran in [TIME]\nverify: a failed`]),
    );
  });

  describe("pyrefly's summary in a verify run", () => {
    const DIAGNOSTIC = "ERROR Returned type `int` is not assignable [bad-return]\n";
    const MISSING = "ERROR: file or directory not found: skills/a/test_skill.py\n\n";

    it.each([
      " INFO 0 errors\n",
      " INFO 1 error\n",
      " INFO 1,200 errors\n",
      " INFO 0 errors (1 suppressed)\n",
      " INFO 1 diagnostic (1 suppressed)\n",
      " INFO 0 errors (1 suppressed, 2 warnings not shown, use `--min-severity=warn` to see them)\n",
      "No Python files matched pattern `/repo/skills/a`\n",
    ])("keys %j the same wherever it lands among the stdout lines", (outcome) => {
      const stdout = [
        "verify: a: format\n",
        "verify: a: pyrefly\n",
        DIAGNOSTIC,
        "verify: a: pytest\n",
        ".",
        ".  [100%]\n",
        "2 passed in 0.01s\n",
      ];
      const keys = stdout.map((_, i) =>
        normalizeCodingTask(
          `${stdout.toSpliced(i + 1, 0, outcome).join("")}verify: a failed pyrefly\n`,
        ),
      );

      expect(new Set(keys)).toEqual(
        new Set([
          `verify: a: format\nverify: a: pyrefly\n${outcome}${DIAGNOSTIC}verify: a: pytest\n..  [100%]\n2 passed in [TIME]\nverify: a failed pyrefly\n`,
        ]),
      );
    });

    it("keys it the same around pytest's missing test file, whose streams also cross", () => {
      const summary = " INFO 0 errors\n";
      const keys = [
        `${summary}verify: a: pytest\n${MISSING}\nno tests ran in 0.00s\n`,
        `verify: a: pytest\n${summary}${MISSING}\nno tests ran in 0.00s\n`,
        `verify: a: pytest\n\nno tests ran in 0.00s\n${summary}${MISSING}`,
        `${summary}${MISSING}verify: a: pytest\n\nno tests ran in 0.00s\n`,
      ].map((output) =>
        normalizeCodingTask(`verify: a: pyrefly\n${output}verify: a failed pytest\n`),
      );

      expect(new Set(keys)).toEqual(
        new Set([
          `verify: a: pyrefly\n${summary}verify: a: pytest\n${MISSING.trimEnd()}\nno tests ran in [TIME]\nverify: a failed pytest\n`,
        ]),
      );
    });

    it("keeps each skill's summary with that skill", () => {
      const late = (a: string, b: string) =>
        `verify: a: pyrefly\nverify: a: pytest\n${a}verify: b: pyrefly\nverify: b: pytest\n${b}`;
      const inOrder = (a: string, b: string) =>
        `verify: a: pyrefly\n${a}verify: a: pytest\nverify: b: pyrefly\n${b}verify: b: pytest\n`;
      const [none, one] = [" INFO 0 errors\n", " INFO 1 error\n"];

      expect(normalizeCodingTask(late(none, one))).toBe(inOrder(none, one));
      expect(normalizeCodingTask(late(one, none))).toBe(inOrder(one, none));
    });

    it.each([
      ["error count", " INFO 1 error\n", " INFO 2 errors\n"],
      ["suppressed count", " INFO 0 errors (1 suppressed)\n", " INFO 0 errors (2 suppressed)\n"],
      ["suppression", " INFO 0 errors\n", " INFO 0 errors (1 suppressed)\n"],
      ["missing summary", " INFO 0 errors\n", ""],
      ["diagnostic", ` INFO 1 error\n${DIAGNOSTIC}`, " INFO 1 error\nERROR Parse error\n"],
    ])("keeps the result, so another %s still misses", (_what, a, b) => {
      const output = (result: string) => `verify: a: pyrefly\n${result}verify: a: pytest\n`;
      expect(normalizeCodingTask(output(a))).not.toBe(normalizeCodingTask(output(b)));
    });

    it("tells pyrefly's summary from the same words a test prints", () => {
      const a =
        "verify: a: pyrefly\n INFO 0 errors\nverify: a: pytest\n INFO 0 errors (1 suppressed)\n";
      const b =
        "verify: a: pyrefly\nverify: a: pytest\n INFO 0 errors\n INFO 0 errors (1 suppressed)\n";
      expect(normalizeCodingTask(a)).not.toBe(normalizeCodingTask(b));
    });

    it("leaves the same words outside a skill's section alone", () => {
      const text =
        " INFO 0 errors\nverify: a: pyrefly\nverify: a: pytest\nverify: a failed pyrefly\n INFO 0 errors\n";
      expect(normalizeCodingTask(text)).toBe(text);
    });
  });

  it("keeps the suite's counts, so another outcome still misses", () => {
    expect(normalizeCodingTask("4 failed in 0.31s")).not.toBe(
      normalizeCodingTask("3 failed in 0.31s"),
    );
  });

  it("leaves an id or an address outside a Python repr alone", () => {
    const text = "the row where id='123', mapped at 0x7f61";
    expect(normalizeCodingTask(text)).toBe(text);
  });

  it("covers a commit list that ends the text", () => {
    expect(normalizeCodingTask("Recent commits:\n72bfa7a first")).toBe(
      "Recent commits:\n[SHA] first",
    );
  });
});
