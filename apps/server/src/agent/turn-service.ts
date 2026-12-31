/**
 * Assemble the scoped `Service` one agent turn's tools run against. Shared by
 * `handle-message` and the pipeline stage turn so the memory filter, the
 * core-memory scope and pending-memory staging have one definition; each
 * caller decides which optional namespaces (coding, skills, scheduling,
 * pipelines) its turn exposes.
 */

import { ok } from "neverthrow";
import type { Transaction, Transactor } from "../db/index.js";
import type { MemoryProvider } from "../memory/provider.js";
import type { SkillsService } from "../skills/skills-service.js";
import type { CodingService } from "./coding/service.js";
import { createCoreMemoryNamespace } from "./core-memory/core-memory-namespace.js";
import type { CoreMemoryScope } from "./core-memory/scope.js";
import type { FileWorkspace } from "./files.js";
import type { ClassPolicy, MemoryReader } from "./memory-access.js";
import type { PipelinesService } from "./pipeline/pipelines-service.js";
import { withoutSharedWrites } from "./profile/without-shared-writes.js";
import type { SchedulingService } from "./scheduling/scheduling-service.js";
import { createService, type Service, type StageRetainOptions } from "./service.js";
import type { AgentStore, PendingMemoryOrigin, Profile } from "./store/index.js";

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

export interface TurnServiceArgs {
  /**
   * The conversation whose turns share the files namespace's read state; null
   * for a skill run outside one, whose reads gate only its own writes.
   */
  conversationId: string | null;
  /** The conversation's user — the memory bank owner. */
  userId: string;
  profile: Profile | undefined;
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

  const { reader, classes } = await loadReader(deps, userId, profile?.id);

  const service = createService(
    deps.memory,
    userId,
    reader.scope,
    reader.speakerClass,
    classes,
    args.conversationId !== null
      ? deps.fileWorkspace.forConversation(args.conversationId)
      : deps.fileWorkspace.forRun(),
    createCoreMemoryNamespace(deps, { userId, scope: args.coreMemoryScope }),
    async (content, opts) => {
      await args.retainWriter(async (tx) => {
        await deps.agentStore.stagePendingMemory(tx, {
          userId,
          // Snapshot the staging profile so the Observer drain stamps the
          // right `profile_class:<class>` tag at retain time — without this, a
          // row staged by an `intimate`-class profile could be drained by an
          // idle on a `general`-class conversation and end up tagged as
          // `general`, leaking across speaker isolation.
          profileId: profile?.id ?? null,
          content,
          ...(opts?.context !== undefined && { context: opts.context }),
          ...stagingOrigin(opts),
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

/**
 * What the profile may read now. Its grants and the registry come from one
 * snapshot: a grant from an earlier one could name a class removed since and
 * made again. The registry is the conversation user's, not the profile's, since
 * an org profile speaks for that user.
 */
async function loadReader(
  deps: Pick<TurnServiceDeps, "runInTx" | "agentStore">,
  userId: string,
  profileId: string | undefined,
): Promise<{ reader: MemoryReader; classes: ReadonlyArray<ClassPolicy> }> {
  return deps.runInTx(async (tx) => {
    const classes = await deps.agentStore.listProfileClasses(tx, userId);
    if (profileId === undefined) return { reader: { scope: null, speakerClass: null }, classes };
    const profile = await deps.agentStore.getProfile(tx, profileId);
    // Its conversation or run refers to it, so it can't be deleted.
    if (profile === undefined) throw new Error(`profile ${profileId} not found`);
    return {
      reader: { scope: profile.memoryScope, speakerClass: profile.profileClass },
      classes,
    };
  });
}

/** A skill's write stages as `skill`, naming it; every other write as `live_retain`. */
function stagingOrigin(opts: StageRetainOptions | undefined): PendingMemoryOrigin {
  return opts?.source === "skill"
    ? { source: "skill", skillName: opts.skillName }
    : { source: "live_retain" };
}
