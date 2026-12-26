import picomatch from "picomatch";

/** Braces around one alternative, which isn't a range such as `{1..3}`. */
const LONE_ALTERNATIVE = /\{(?![^{},.]+\.\.[^{},.]+\})[^{},]*\}/;

/** Innermost braces, with what they hold. */
const BRACE_GROUP = /\{[^{}]*\}/g;

function outsideBraces(pattern: string): string {
  const rest = pattern.replace(BRACE_GROUP, "");
  return rest === pattern ? rest : outsideBraces(rest);
}

/**
 * Why a pattern can't mean what it says, or null. The matcher itself takes an
 * unbalanced brace or bracket, braces around one alternative, or a comma
 * outside braces, and reads them as part of a name, which no tool has: the
 * pattern matches nothing, or, after `!`, everything.
 */
export function toolPatternProblem(pattern: string): string | null {
  if (pattern.split("{").length !== pattern.split("}").length) return "its braces don't pair up";
  if (LONE_ALTERNATIVE.test(pattern))
    return "its braces hold one alternative: write it without them";
  if (outsideBraces(pattern).includes(",")) {
    return "it holds a list: give each tool by itself, or put alternatives in braces";
  }
  if (pattern === "!") return "it excludes nothing";
  try {
    picomatch.makeRe(pattern, { dot: false, nocase: false, debug: true, strictBrackets: true });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Compile a list of tool-name patterns (exact names or picomatch globs) into a
 * single matcher predicate. Used by the per-turn tool composer in
 * `composeTurnTools` to gate every tool source — built-ins, skills, MCP —
 * against the active profile's `toolSet`.
 *
 * Each entry can be an exact tool name (`"memory_recall"`) or a
 * picomatch-compatible glob (`"mcp__github__*"`, `"memory_*"`,
 * `"mcp__{github,linear}__*"`). picomatch is invoked with `dot: false` and
 * `nocase: false`; the matcher is case-sensitive. Empty patterns array
 * returns a matcher that rejects everything (chat-only profile), and an empty
 * pattern matches nothing.
 *
 * Compiles each pattern once per call — safe to invoke once per resolveTools.
 */
export function compileToolMatchers(patterns: readonly string[]): (name: string) => boolean {
  // picomatch throws on an empty pattern, which a stored tool set can hold.
  const matchers = patterns
    .filter((p) => p !== "")
    .map((p) => picomatch(p, { dot: false, nocase: false }));
  return (name) => matchers.some((m) => m(name));
}
