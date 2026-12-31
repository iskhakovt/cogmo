import { ok, type Result } from "neverthrow";
import type {
  MemoryProvider,
  RecallOptions,
  RecallResult,
  ReflectOptions,
  ReflectResult,
  RetainOptions,
  TagGroup,
  TagsMatch,
} from "../memory/provider.js";
import type { SkillsService } from "../skills/skills-service.js";
import type { CodingService } from "./coding/service.js";
import type { CoreMemoryView } from "./core-memory/scope.js";
import type {
  CoreMemoryWrite,
  CoreMemoryWriteError,
} from "./core-memory/write-core-memory-block.js";
import type { PipelinesService } from "./pipeline/pipelines-service.js";
import type { SchedulingService } from "./scheduling/scheduling-service.js";
import type { SkillMemoryOrigin } from "./store/index.js";
import type { ProfileMemoryScope } from "./store/schema.js";

/**
 * Service interface — the ACL boundary between tools and external systems.
 *
 * Tools interact with the outside world exclusively through this interface.
 * The orchestrator constructs a scoped Service per conversation turn,
 * baking in userId, profile access rules, and tag filters. Tools never
 * see raw service references (MemoryProvider, Database, etc.).
 *
 * Today this is an in-process typed interface. For future WASM plugins,
 * a bridge implements Service by routing calls across the boundary.
 * Tools always see the same interface regardless of execution environment.
 */
export interface FileEntry {
  path: string;
  size: number;
  lastModified: Date;
}

/** How a file call runs: `signal` aborts its requests to object storage. */
export interface FileCallOptions {
  signal?: AbortSignal;
}

/**
 * An expected file-workspace failure: a missing file, an edit that doesn't
 * apply, or a write the read-before-write guard refuses. `op` names the
 * refused operation for the guard's failures.
 */
export type FileError =
  | { kind: "not_found"; path: string }
  | { kind: "missing_for_edit"; path: string }
  | { kind: "not_read"; path: string; op: "edit" | "overwrite" }
  | { kind: "partial_view"; path: string; op: "edit" | "overwrite" }
  | { kind: "stale"; path: string; op: "edit" | "overwrite" }
  | { kind: "empty_old_string"; path: string }
  | { kind: "identical_strings"; path: string }
  | { kind: "old_string_not_found"; path: string }
  | { kind: "ambiguous_old_string"; path: string; occurrences: number }
  /** A write or edit under a prefix that holds hidden attachments. */
  | { kind: "attachment_path"; path: string }
  /** The turn's profile is private, and every profile reads the workspace. */
  | { kind: "private_profile" };

/** Why a memory write stored nothing: the turn's profile is private, and every profile reads memory. */
export type RetainRefused = { kind: "private_profile" };

/** Prompt guidance for the memory Service namespace. */
export const MEMORY_PROMPT_GUIDANCE = `You have persistent memory across conversations. Use it well:
- **Recall first**: At the start of a conversation or when a topic comes up, check if you already know relevant context.
- **Retain important things**: Events, details (including a family member's), one-off decisions, commitments, facts about other people, what used to be true. Ask yourself: "would knowing this help me in a future conversation?" Who the user is (including who their close family are), their active projects and standing preferences and constraints go to core memory instead.
- **Don't over-retain**: Skip greetings, small talk, information already saved in files, and things the user said are temporary.
- **Update, don't duplicate**: If you learn something that contradicts a previous memory, retain the new version with context about the change.
- **Recall vs reflect**: \`memory_recall\` returns raw matching facts — fast, cheap, best for looking something up. \`memory_reflect\` runs an agentic synthesis loop across many memories — slower and more expensive, best for open-ended questions that need multi-hop reasoning (e.g. "summarise what I know about X", "what risks should I watch for on project Y?").`;

/** Prompt guidance for the coreMemory Service namespace. */
export const CORE_MEMORY_PROMPT_GUIDANCE = `Core memory blocks (the User section) are shown in every conversation. They hold what every conversation needs: who the user is (name, role and employer, home and timezone, who their close family are), their active projects, and standing preferences and constraints. The \`identity\` block holds their name and what to call them, their home and timezone, and the languages they speak, as true in every persona; a name or form of address for one persona goes in that persona's other blocks, as do role and employer, family, projects and preferences. When you write \`identity\`, remove from other blocks any line it now holds. When any of this is new or changes, even in passing, call \`core_memory_update\` in the same turn, rewriting the whole block and keeping what still holds. Blocks state current facts only: a change replaces the old value without mentioning it, a finished project leaves the block, and relative time words ("recently", "last month") stay out, since they go stale. Everything else goes to long-term memory: events, details (including a family member's), one-off decisions, facts about other people, and what used to be true.`;

export interface CoreMemoryBlock {
  key: string;
  content: string;
}

/**
 * Options for staging a retain. The agent's `memory_retain` omits `source`
 * and stages as `live_retain`; a skill's `ctx.memory.remember` stages as
 * `skill`, naming the skill.
 */
export type StageRetainOptions = { context?: string } & (
  | { source?: "live_retain" }
  | SkillMemoryOrigin
);

/**
 * Stage a memory write to the agent store's pending_memories table.
 *
 * Pre-bound to a user — `createService` injects a closure that captures
 * userId so the tool surface stays user-agnostic.
 */
export type StageRetainFn = (
  content: string,
  opts?: StageRetainOptions,
) => Promise<Result<void, RetainRefused>>;

export interface Service {
  memory: {
    recall(query: string, opts?: RecallOptions): Promise<RecallResult>;
    retain(content: string, opts?: RetainOptions): Promise<Result<void, RetainRefused>>;
    reflect(query: string, opts?: ReflectOptions): Promise<ReflectResult>;
    /**
     * Stage a fact for Observer classification + retention to Hindsight.
     * Returns once the row is durable in pending_memories; the fact becomes
     * searchable in Hindsight on the next conversation/idle drain.
     */
    stageRetain: StageRetainFn;
  };
  files: {
    read(path: string, opts?: FileCallOptions): Promise<Result<string, FileError>>;
    write(path: string, content: string, opts?: FileCallOptions): Promise<Result<void, FileError>>;
    edit(
      path: string,
      oldString: string,
      newString: string,
      opts?: FileCallOptions & { replaceAll?: boolean },
    ): Promise<Result<void, FileError>>;
    list(prefix?: string, opts?: FileCallOptions): Promise<FileEntry[]>;
  };
  /** The conversation user's core memory, confined to the turn's scope. */
  coreMemory: {
    /** The turn's scope and the blocks it sees, in the order they render. */
    get(): Promise<CoreMemoryView>;
    /**
     * Write a block where the turn's scope sends it, under a key
     * `BLOCK_KEY_PATTERN` admits (`writeCoreMemoryBlock`).
     */
    update(key: string, content: string): Promise<Result<CoreMemoryWrite, CoreMemoryWriteError>>;
  };
  /**
   * Coding-delegation surface. Optional — only present when the sandbox
   * module is initialized (SANDBOX_RUNTIME set). Tools that depend on it
   * fail with a clear error when absent.
   */
  coding?: CodingService;
  /**
   * Skills authoring surface — register / approve / deny / rollback.
   * Optional because some tests skip the skills runner; production wiring
   * always populates it.
   */
  skills?: SkillsService;
  /**
   * Scheduling surface — `schedule_task` / `list_tasks` / `remove_task`
   * agent tools, the wizard's recurring-tasks step, and `/schedules`.
   * Optional so tests can opt out; production wiring always populates
   * it (factory in `src/agent/scheduling/scheduling-service.ts`).
   */
  scheduling?: SchedulingService;
  /**
   * User-defined pipelines surface — `define_pipeline` /
   * `activate_pipeline` / `list_pipelines` agent tools. Optional so tests
   * can opt out; production wiring always populates it (factory in
   * `src/agent/pipeline/pipelines-service.ts`).
   */
  pipelines?: PipelinesService;
}

/**
 * Create a scoped Service for a conversation turn.
 *
 * Wraps a MemoryProvider, scoping all operations to the given bank
 * and folding the profile's `memoryScope` (if any) into every recall
 * and reflect as a `tag_groups` ACL filter. Tools that use this
 * service cannot access other users' data or bypass the scope.
 *
 * `speakerClass` and `restrictedClassNames` together drive fail-closed
 * recall on the speaker dimension: any class flagged `restricted` in
 * `profile_classes` is hidden unless the profile either opts in via
 * `memory_scope.profileClasses` or speaks as the class itself
 * (auto-include — a restricted-speaker profile reads its own writes by
 * default). The NOT leaf is built even when `memoryScope` is null, so
 * a profile without an explicit scope still benefits from fail-closed
 * defaults on marked classes.
 *
 * Retain is intentionally not scoped — writes go to Hindsight as-is,
 * and tagging happens at extraction time via the Observer drain.
 */
export function createService(
  memory: MemoryProvider,
  bankId: string,
  memoryScope: ProfileMemoryScope | null,
  speakerClass: string | null,
  classes: ReadonlyArray<ClassPolicy>,
  files: Service["files"],
  coreMemory: Service["coreMemory"],
  stageRetain: StageRetainFn,
  coding?: CodingService,
  skills?: SkillsService,
  scheduling?: SchedulingService,
  pipelines?: PipelinesService,
): Service {
  const leaves = buildIsolationLeaves({ scope: memoryScope, speakerClass }, classes);
  return {
    memory: {
      recall: (query, opts) => memory.recall(bankId, query, withinScope(leaves, opts)),
      retain: async (content, opts) => ok(await memory.retain(bankId, content, opts)),
      reflect: (query, opts) => memory.reflect(bankId, query, withinScope(leaves, opts)),
      stageRetain,
    },
    files,
    coreMemory,
    ...(coding !== undefined && { coding }),
    ...(skills !== undefined && { skills }),
    ...(scheduling !== undefined && { scheduling }),
    ...(pipelines !== undefined && { pipelines }),
  };
}

/** The options that filter by tag, which recall and reflect share. */
type TagOptions = Pick<RecallOptions, "tags" | "tagsMatch" | "tagGroups">;

/**
 * A caller's options with its filter ANDed onto the reader's leaves, so a tool,
 * a skill or the model can only narrow what the reader sees.
 *
 * A caller's leaf defaults to `any` (Hindsight's default), not `any_strict`:
 * the reader's leaves already exclude untagged facts.
 */
function withinScope<O extends TagOptions>(
  leaves: ReadonlyArray<TagGroup>,
  opts: O | undefined,
): Omit<O, keyof TagOptions> & { tagGroups: TagGroup[] } {
  const { tags = [], tagsMatch, tagGroups = [], ...rest } = opts ?? ({} as O);
  const caller: TagGroup[] = tags.length > 0 ? [{ tags, match: tagsMatch ?? "any" }] : [];
  return { ...rest, tagGroups: [{ and: [...leaves, ...caller, ...tagGroups] }] };
}

/**
 * The leaves of a reader's filter: compartment and trust where the profile has
 * a scope, and always the origin (`originFilter`). All are strict, so a fact
 * that lacks a dimension's tag is not returned.
 */
function buildIsolationLeaves(
  reader: MemoryReader,
  classes: ReadonlyArray<ClassPolicy>,
): TagGroup[] {
  const { scope } = reader;
  const scoped: TagGroup[] =
    scope === null
      ? []
      : [
          { tags: scope.compartments.map((c) => `compartment:${c}`), match: "any_strict" },
          { tags: scope.trust.map((t) => `trust:${t}`), match: "any_strict" },
        ];
  return [...scoped, ...originFilter(reader, classes)];
}
