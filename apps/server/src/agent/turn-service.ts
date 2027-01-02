/**
 * Assemble the scoped `Service` one agent turn's tools run against. Shared by
 * `handle-message` and the pipeline stage turn so the memory filter, the
 * core-memory scope and pending-memory staging have one definition. The
 * namespaces other features provide come from `TurnServiceArgs.features`.
 */

import { ok } from "neverthrow";
import * as R from "remeda";
import type { Transaction, Transactor } from "../db/index.js";
import type { MemoryProvider } from "../memory/provider.js";
import { createCoreMemoryNamespace } from "./core-memory/core-memory-namespace.js";
import type { CoreMemoryScope } from "./core-memory/scope.js";
import type { FileWorkspace } from "./files.js";
import { type ClassPolicy, type MemoryReader, mayBeShown } from "./memory-access.js";
import { commonOrigin, type MemoryOrigin, speakerOrigin } from "./memory-tags.js";
import { withoutSharedWrites } from "./profile/without-shared-writes.js";
import {
  createService,
  type FeatureServices,
  type Service,
  type StageRetainOptions,
} from "./service.js";
import type { AgentStore, PendingMemoryOrigin, Profile } from "./store/index.js";
import type { TurnBatchSource } from "./store/turns.js";
import type { ToolRegistry } from "./tools.js";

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
    | "getMessageOrigin"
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

/** Whose words a turn holds, and what it may be shown. */
export interface TurnAccess {
  /** The origin of a row written now in the turn's words. */
  spokenOrigin: (tx: Transaction) => Promise<MemoryOrigin>;
  /** Whether words of an origin may be shown to the turn. */
  mayBeShown: (origin: MemoryOrigin) => boolean;
}

/** What a feature scopes its service by: the turn whose tool call it serves. */
export interface FeatureTurn extends TurnAccess {
  conversationId: string;
  userId: string;
  profileId: string;
  profile: Profile | undefined;
  batchSource: TurnBatchSource;
  /** The turn snapshot's model. */
  model: string;
  /** The turn's frozen tools. */
  tools: ToolRegistry;
  /** The tools as their sources offer them now. */
  liveTools: ToolRegistry;
}

/** The features' services for one turn; boot lists the features. */
export type FeatureServicesFor = (turn: FeatureTurn) => FeatureServices;

export interface TurnServiceArgs {
  /**
   * The conversation whose turns share the files namespace's read state; null
   * for a skill run outside one, whose reads gate only its own writes.
   */
  conversationId: string | null;
  /** The conversation's user — the memory bank owner. */
  userId: string;
  profile: Profile | undefined;
  /** The turn's user row; null for a skill run outside a turn. */
  userMessageId: string | null;
  /** The turn's frozen core-memory scope (`loadCoreMemoryScope`). */
  coreMemoryScope: CoreMemoryScope;
  /** The features' namespaces; absent where no tool runs on them. */
  features?: (access: TurnAccess) => FeatureServices;
  /** Where `memory.stageRetain` writes its row. */
  retainWriter: RetainWriter;
}

export async function buildTurnService(
  deps: TurnServiceDeps,
  args: TurnServiceArgs,
): Promise<Service> {
  const { userId, profile } = args;

  const reading = await deps.runInTx((tx) => loadReaders(tx, deps, userId, profile));

  const service = createService(
    deps.memory,
    userId,
    reading.readers,
    reading.classes,
    args.conversationId !== null
      ? deps.fileWorkspace.forConversation(args.conversationId)
      : deps.fileWorkspace.forRun(),
    createCoreMemoryNamespace(deps, { userId, scope: args.coreMemoryScope }),
    async (content, opts) => {
      await args.retainWriter(async (tx) => {
        await deps.agentStore.stagePendingMemory(tx, {
          userId,
          profileId: profile?.id ?? null,
          origin: await stagedOrigin(deps, tx, args),
          content,
          ...(opts?.context !== undefined && { context: opts.context }),
          ...stagingOrigin(opts),
        });
      });
      return ok(undefined);
    },
    args.features?.({
      spokenOrigin: (tx) => stagedOrigin(deps, tx, args),
      mayBeShown: reading.mayBeShown,
    }),
  );
  return profile?.private === true ? withoutSharedWrites(service) : service;
}

/**
 * Whose words a write staged now holds: the turn's, or the run's profile's as it
 * was loaded. Once the profile's class has changed since, they have no one origin.
 */
async function stagedOrigin(
  deps: Pick<TurnServiceDeps, "agentStore">,
  tx: Transaction,
  { userId, profile, userMessageId }: TurnServiceArgs,
): Promise<MemoryOrigin> {
  if (profile === undefined) return { kind: "unknown" };
  const begun =
    userMessageId === null
      ? speakerOrigin(profile, userId)
      : await deps.agentStore.getMessageOrigin(tx, userMessageId);
  const now = speakerOrigin(await deps.agentStore.getProfile(tx, profile.id), userId);
  return commonOrigin([begun, now]);
}

export interface ReaderDeps {
  agentStore: Pick<AgentStore, "getProfile" | "listProfileClasses">;
}

/**
 * Whom the turn reads for: the profile as its caller loaded it, and as it is in
 * the registry's snapshot. Its tools and skills came with the first, so a grant
 * made since isn't theirs; and the first alone could grant a class removed
 * since and made again. The registry is the conversation user's, not the
 * profile's, since an org profile speaks for that user.
 */
export async function loadReaders(
  tx: Transaction,
  deps: ReaderDeps,
  userId: string,
  loaded: Profile | undefined,
): Promise<TurnReaders> {
  const classes = await deps.agentStore.listProfileClasses(tx, userId);
  if (loaded === undefined) return readersOf([{ scope: null, speakerClass: null }], classes);
  const current = await deps.agentStore.getProfile(tx, loaded.id);
  // Its conversation or run refers to it, so it can't be deleted.
  if (current === undefined) throw new Error(`profile ${loaded.id} not found`);
  return readersOf(R.uniqueWith([loaded, current].map(readerOf), R.isDeepEqual), classes);
}

/** Whom a turn reads for, and what all of them may be shown. */
export interface TurnReaders extends Pick<TurnAccess, "mayBeShown"> {
  readers: ReadonlyArray<MemoryReader>;
  classes: ReadonlyArray<ClassPolicy>;
}

function readersOf(
  readers: ReadonlyArray<MemoryReader>,
  classes: ReadonlyArray<ClassPolicy>,
): TurnReaders {
  return {
    readers,
    classes,
    mayBeShown: (origin) => readers.every((reader) => mayBeShown(reader, origin, classes)),
  };
}

function readerOf(profile: Profile): MemoryReader {
  return { scope: profile.memoryScope, speakerClass: profile.profileClass };
}

/** A skill's write stages as `skill`, naming it; every other write as `live_retain`. */
function stagingOrigin(opts: StageRetainOptions | undefined): PendingMemoryOrigin {
  return opts?.source === "skill"
    ? { source: "skill", skillName: opts.skillName }
    : { source: "live_retain" };
}
