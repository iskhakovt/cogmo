import picomatch from "picomatch";
import { match } from "ts-pattern";

/** Innermost braces, with what they hold. */
const BRACE_GROUP = /\{([^{}]*)\}/;

/** The matcher makes a range a character class, so each end is one character. */
const BRACE_RANGE = /^[^{},.]\.\.[^{},.]$/;

/** {@link toolPatternProblem} of the braces, innermost first, and of what is outside them. */
function braceProblem(pattern: string): string | null {
  const group = BRACE_GROUP.exec(pattern);
  if (group === null) {
    if (/[{}]/.test(pattern)) return "its braces don't pair up";
    return pattern.includes(",")
      ? "it holds a list: give each tool by itself, or put alternatives in braces"
      : null;
  }
  const [braces, held = ""] = group;
  if (!held.includes(",") && !BRACE_RANGE.test(held)) {
    return "its braces must hold alternatives, as in {a,b}, or a range of single characters, as in {1..3}";
  }
  // A resolved group stands as one character of the name around it.
  return braceProblem(pattern.replace(braces, () => "x"));
}

/**
 * Why a pattern can't mean what it says, or null. The matcher itself takes an
 * unbalanced brace or bracket, braces around one alternative, or a comma
 * outside braces, and reads them as part of a name, which no tool has: the
 * pattern matches nothing, or, after `!`, everything.
 */
export function toolPatternProblem(pattern: string): string | null {
  const braces = braceProblem(pattern);
  if (braces !== null) return braces;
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

/** Where an offered tool comes from: Cogmo itself (sub-agents included), the skill library or a tool server. */
export type ToolSource = "cogmo" | "skill" | "mcp";

/** What decides a profile's tools: its tool set, and whether the profile is private. */
export interface ProfileToolSet {
  readonly toolSet: readonly string[];
  readonly private: boolean;
}

/** A profile that is gone, or that the conversation has left, offers no tool. */
export const NO_PROFILE_TOOLS: ProfileToolSet = { toolSet: [], private: false };

/**
 * Tools a private profile never offers: each writes a store every profile
 * reads (design/agents.md → Private Profiles).
 */
export const PRIVATE_PROFILE_CLOSED_TOOLS: ReadonlySet<string> = new Set([
  "memory_retain",
  "core_memory_update",
  "write_file",
  "edit_file",
  "define_pipeline",
  "activate_pipeline",
  "register_skill",
]);

/**
 * The built-ins known to stay inside: they reach Cogmo's own stores and the
 * chat, and nothing else. Any other named tool is reported to the operator
 * (`privateToolReach`).
 */
export const TOOLS_KNOWN_INSIDE: ReadonlySet<string> = new Set([
  "get_current_time",
  "memory_recall",
  "memory_reflect",
  "core_memory_read",
  "read_file",
  "list_files",
  "send_document",
  "schedule_task",
  "list_tasks",
  "remove_task",
  "list_pipelines",
  "start_pipeline",
]);

/** The built-ins that reach something else: the web, an image provider, a repo. */
export const TOOLS_REACHING_OUTSIDE: ReadonlySet<string> = new Set([
  "web_search",
  "web_answer",
  "fetch_url",
  "generate_image",
  "delegate_coding",
]);

/**
 * Whether the name is one of Cogmo's own tools', a sub-agent's or a tool
 * server's, whether that tool is there or not: while it isn't, nothing else
 * would keep a skill from standing in for it.
 */
function isReservedFromSkills(name: string): boolean {
  return (
    TOOLS_KNOWN_INSIDE.has(name) ||
    TOOLS_REACHING_OUTSIDE.has(name) ||
    PRIVATE_PROFILE_CLOSED_TOOLS.has(name) ||
    /^(?:mcp|subagent)__/.test(name)
  );
}

/** The server prefix an MCP entry spells out: a server's name holds no `__` and no glob character. */
const LITERAL_SERVER_PREFIX = /^mcp__[a-z0-9]+(?:_[a-z0-9]+)*__/;

/** A name with no glob character, so an entry that can only match itself. */
const EXACT_NAME = /^[\w-]+$/;

/** How a private profile reads one entry of its tool set. */
export type PrivateToolEntry =
  /** The tool of exactly this name. */
  | { kind: "exact"; name: string }
  /** Tools of the one server the entry spells out, `prefix` being `mcp__<server>__`. */
  | { kind: "server"; prefix: string }
  /** A pattern that names no server: it offers nothing. */
  | { kind: "ignored" };

export function readPrivateToolEntry(entry: string): PrivateToolEntry {
  if (EXACT_NAME.test(entry)) return { kind: "exact", name: entry };
  const prefix = LITERAL_SERVER_PREFIX.exec(entry)?.[0];
  return prefix === undefined ? { kind: "ignored" } : { kind: "server", prefix };
}

/**
 * Whether an entry spells out the tool server `server`, as one of its tools'
 * names or as a pattern over them. `*` matches its tools without naming it.
 */
export function namesServer(toolSet: ReadonlyArray<string>, server: string): boolean {
  return toolSet.some((entry) => LITERAL_SERVER_PREFIX.exec(entry)?.[0] === `mcp__${server}__`);
}

/**
 * Which tools a profile offers, for every source. A shared profile's entries
 * are the patterns of {@link compileToolMatchers}. A private one's offer only
 * what they name, so nothing added later is in it unasked, and a skill can't
 * stand in for a tool server's tool, a sub-agent or one of Cogmo's own tools
 * by taking its name.
 */
export function profileToolMatcher(
  profile: ProfileToolSet,
): (name: string, source: ToolSource) => boolean {
  if (!profile.private) return compileToolMatchers(profile.toolSet);
  const offers = profile.toolSet.map((entry) =>
    match(readPrivateToolEntry(entry))
      .returnType<(name: string, source: ToolSource) => boolean>()
      .with(
        { kind: "exact" },
        ({ name: named }) =>
          (name) =>
            name === named,
      )
      .with({ kind: "server" }, ({ prefix }) => {
        const matches = compileToolMatchers([entry]);
        return (name, source) => source === "mcp" && name.startsWith(prefix) && matches(name);
      })
      .with({ kind: "ignored" }, () => () => false)
      .exhaustive(),
  );
  return (name, source) =>
    !PRIVATE_PROFILE_CLOSED_TOOLS.has(name) &&
    !(source === "skill" && isReservedFromSkills(name)) &&
    offers.some((offer) => offer(name, source));
}
