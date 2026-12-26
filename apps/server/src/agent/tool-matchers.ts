import picomatch from "picomatch";

/** Names, `*`, `?` and alternatives in braces, all of it excluded by a leading `!`. The matcher throws on a very long one. */
const PLAIN_PATTERN = /^(?=.{1,1000}$)!?(?:[\w*?-]|\{[\w*?-]+(?:,[\w*?-]+)+\})+$/;

/**
 * Whether a pattern is one the CLI takes. The matcher knows more syntax, and
 * reads what it can't make sense of (an unpaired brace, a list of names) as
 * part of a name, which no tool has: such a pattern matches nothing, or, after
 * `!`, everything.
 */
export function isPlainToolPattern(pattern: string): boolean {
  return PLAIN_PATTERN.test(pattern);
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
