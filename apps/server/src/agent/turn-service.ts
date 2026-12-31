/**
 * Assemble the scoped `Service` one agent turn's tools run against. Shared by
 * `handle-message` and the pipeline stage turn so the memory filter, the
 * core-memory scope and pending-memory staging have one definition; each
 * caller decides which optional namespaces (coding, skills, scheduling,
 * pipelines) its turn exposes.
 */

import { ok } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../db/index.js";
import type { MemoryProvider } from "../memory/provider.js";
import type { SkillsService } from "../skills/skills-service.js";
import type { CodingService } from "./coding/service.js";
import { createCoreMemoryNamespace } from "./core-memory/core-memory-namespace.js";
import type { CoreMemoryScope } from "./core-memory/scope.js";
import type { FileWorkspace } from "./files.js";
import type { ClassPolicy, MemoryReader } from "./memory-access.js";
import { isSameOrigin, type MemoryOrigin, speakerOrigin } from "./memory-tags.js";
import type { PipelinesService } from "./pipeline/pipelines-service.js";
import { withoutSharedWrites } from "./profile/without-shared-writes.js";
import type { SchedulingService } from "./scheduling/scheduling-service.js";
import { createService, type Service, type StageRetainOptions } from "./service.js";
import type { AgentStore, PendingMemoryWriter, Profile } from "./store/index.js";

export interface TurnServiceDeps {
  runInTx: Transactor;
  agentStore: Pick<
    AgentStore,
    | "getProfile"
    | "listProfileClasses"
    | "getCoreMemoryBlocks"
    | "upsertCoreMemoryBlock"
    | "deleteCoreMemoryBlock"
    | "stagePendingMemory"
    | "getTurnOriginByMessage"
  >;
  memory: MemoryProvider;
  fileWorkspace: FileWorkspace;
}

/**
 * Runs the write of one staged retain: `runInTx` gives each its own
 * transaction; `toolCall` holds an `in_settle` call's writes for its settle
 * transaction.
 */
export type RetainWriter = (write: (tx: Transaction) => Promise<void>) => Promise<void>;

/** Whose words the service stages: a turn's, as recorded with its user row, or a skill run's own. */
export type Speaker = { kind: "turn"; userMessageId: string } | { kind: "run" };

export interface TurnServiceArgs {
  /**
   * The conversation whose turns share the files namespace's read state; null
   * for a skill run outside one, whose reads gate only its own writes.
   */
  conversationId: string | null;
  /** The conversation's user — the memory bank owner. */
  userId: string;
  profile: Profile | undefined;
  speaker: Speaker;
  /** The turn's frozen core-memory scope (`loadCoreMemoryScope`). */
  coreMemoryScope: CoreMemoryScope;
  coding: CodingService | undefined;
  skills: SkillsService | undefined;
  scheduling: SchedulingService | undefined;
  pipelines: PipelinesService | undefined;
  /** Where `memory.stageRetain` writes its row. */
  retainWriter: RetainWriter;
}

export async function buildTurnService(
  deps: TurnServiceDeps,
  args: TurnServiceArgs,
): Promise<Service> {
  const { userId, profile } = args;

  const { readers, classes, origin } = await loadReaders(deps, args);

  const service = createService(
    deps.memory,
    userId,
    readers,
    classes,
    args.conversationId !== null
      ? deps.fileWorkspace.forConversation(args.conversationId)
      : deps.fileWorkspace.forRun(),
    createCoreMemoryNamespace(deps, { userId, scope: args.coreMemoryScope }),
    async (content, opts) => {
      await args.retainWriter(async (tx) => {
        await deps.agentStore.stagePendingMemory(tx, {
          userId,
          profileId: profile?.id ?? null,
          origin: await stagedOrigin(deps, tx, args, origin),
          content,
          ...(opts?.context !== undefined && { context: opts.context }),
          ...stagedBy(opts),
        });
      });
      return ok(undefined);
    },
    args.coding,
    args.skills,
    args.scheduling,
    args.pipelines,
  );
  return profile?.private === true ? withoutSharedWrites(service) : service;
}

interface Access {
  readers: ReadonlyArray<MemoryReader>;
  classes: ReadonlyArray<ClassPolicy>;
  /** Whose words the turn or run holds. */
  origin: MemoryOrigin;
}

/**
 * Whom the turn reads for: the profile as its caller loaded it, as it is in the
 * registry's snapshot, and as the turn's origin has it. Its tools and skills
 * came with the first, so a grant made since isn't theirs; the first alone
 * could grant a class removed since and made again; and what the turn reads may
 * end up in facts of its origin. The registry is the conversation user's, not
 * the profile's, since an org profile speaks for that user.
 */
async function loadReaders(
  deps: Pick<TurnServiceDeps, "runInTx" | "agentStore">,
  { userId, profile: loaded, speaker }: Pick<TurnServiceArgs, "userId" | "profile" | "speaker">,
): Promise<Access> {
  return deps.runInTx(async (tx) => {
    const classes = await deps.agentStore.listProfileClasses(tx, userId);
    if (loaded === undefined) {
      return {
        readers: [{ scope: null, speakerClass: null }],
        classes,
        origin: { kind: "unknown" },
      };
    }
    const current = await deps.agentStore.getProfile(tx, loaded.id);
    // Its conversation or run refers to it, so it can't be deleted.
    if (current === undefined) throw new Error(`profile ${loaded.id} not found`);
    const origin = await match(speaker)
      .with({ kind: "turn" }, ({ userMessageId }) =>
        deps.agentStore.getTurnOriginByMessage(tx, userMessageId),
      )
      .with({ kind: "run" }, async () => runOrigin([loaded, current], userId))
      .exhaustive();
    const readers = [readerOf(loaded), readerOf(current), ...speakingAs(origin, loaded)];
    return { readers: R.uniqueWith(readers, R.isDeepEqual), classes, origin };
  });
}

/**
 * What a write staged now holds: the turn's origin, however its profile changed
 * since. A run records none, so its profile is read again, and one whose class
 * changed while it ran has no one origin.
 */
async function stagedOrigin(
  deps: Pick<TurnServiceDeps, "agentStore">,
  tx: Transaction,
  { userId, profile, speaker }: Pick<TurnServiceArgs, "userId" | "profile" | "speaker">,
  begun: MemoryOrigin,
): Promise<MemoryOrigin> {
  if (speaker.kind === "turn" || profile === undefined) return begun;
  const now = speakerOrigin(await deps.agentStore.getProfile(tx, profile.id), userId);
  return isSameOrigin(begun, now) ? begun : { kind: "unknown" };
}

/** A run's origin: its profile's, unless the class changed as the run was set up. */
function runOrigin(seen: readonly [Profile, Profile], userId: string): MemoryOrigin {
  const [loaded, current] = seen.map((profile) => speakerOrigin(profile, userId));
  return loaded !== undefined && current !== undefined && isSameOrigin(loaded, current)
    ? loaded
    : { kind: "unknown" };
}

/** The profile as a turn of this origin; none for an unknown one, whose facts nobody reads. */
function speakingAs(origin: MemoryOrigin, profile: Profile): MemoryReader[] {
  return match(origin)
    .returnType<MemoryReader[]>()
    .with({ kind: "class" }, ({ name }) => [{ scope: profile.memoryScope, speakerClass: name }])
    .with({ kind: "unclassed" }, () => [{ scope: profile.memoryScope, speakerClass: null }])
    .with({ kind: "unknown" }, () => [])
    .exhaustive();
}

function readerOf(profile: Profile): MemoryReader {
  return { scope: profile.memoryScope, speakerClass: profile.profileClass };
}

/** A skill's write stages as `skill`, naming it; every other write as `live_retain`. */
function stagedBy(opts: StageRetainOptions | undefined): PendingMemoryWriter {
  return opts?.source === "skill"
    ? { source: "skill", skillName: opts.skillName }
    : { source: "live_retain" };
}
