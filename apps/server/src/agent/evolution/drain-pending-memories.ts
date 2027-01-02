/**
 * Pending memory drain — classifies and retains rows from the
 * `pending_memories` staging table.
 *
 * The Observer runs the drain as steps that pass ids and the classifier's
 * verdicts, a custom compartment by its row's id, never a row's content (design/observation.md → Steps):
 *
 *   1. `loadPendingBatch` — reads the rows the fire may classify.
 *   2. `classifyPendingIds` — reads those rows again by id and runs the
 *      classifier prompt over them (`classifyPendingMemories`), bounded
 *      concurrency, withholding a row a `memory`-category rule forbids.
 *   3. `retainClassifiedPending` — reads the classified rows again by id
 *      and retains them with their labels (`buildRetainItems`).
 *   4. `drainPendingMemories` — the same in one call, for tests.
 *
 * Failures on a single classification are skipped (row left in the
 * table for the next drain attempt). A withheld row is deleted with the
 * retained ones and never retained. retainBatch is treated as atomic
 * — a batch failure leaves every row pending and rethrows. Each row is
 * retained under its id as the document id, so re-draining a row whose
 * delete failed replaces its document rather than duplicating it.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import { chatTyped } from "../../llm/typed.js";
import { logger } from "../../logger.js";
import type { MemoryProvider, RetainBatchItem } from "../../memory/provider.js";
import { loggableError } from "../../util/loggable-error.js";
import { type MemoryOrigin, memoryLabels } from "../memory-tags.js";
import {
  type AgentStore,
  bindsUnseenUserRule,
  type MemoryRule,
  type PendingMemory,
  type PendingMemoryFilter,
  type PendingMemorySource,
} from "../store/index.js";
import {
  buildClassifiedMemorySchema,
  buildPendingClassificationPrompt,
  buildWithholdingClassifiedMemorySchema,
  type ClassifiedMemory,
  type CompartmentDefinition,
  type CoreCompartment,
  isCoreCompartment,
} from "./memory-extraction-schema.js";
import { loadMemoryRuleBindings, type RuleAccessStore } from "./rule-access.js";

/**
 * Max in-flight classifier calls per chunk. Bounds parallelism so a
 * post-migration drain of hundreds of rows doesn't dispatch every
 * request at once and trip provider rate limits.
 */
const CLASSIFIER_CONCURRENCY = 8;

/** The Observer fire a drain or an extraction runs in. */
export interface ObserverFire {
  conversationId: string;
  userId: string;
  /** The conversation's profile, whose model classifies and extracts. */
  profileId: string;
  /**
   * Whether that profile sees the user's instruction rules and first-party
   * staged facts (`admitsFirstParty`). A third-party fire's model classifies
   * only rows its own profile staged, and none a user's rule it can't see
   * binds; the rest wait for a first-party fire.
   */
  seesUserRules: boolean;
}

export interface ClassifyDeps {
  provider: LlmProvider;
  model: string;
  /**
   * The user's `custom_compartments` rows at fire time. Templated into the
   * classifier prompt and locked into the structured-output schema. Empty
   * array = core-only. Pre-loaded by the Observer so every row in a batch
   * shares the same schema (one compile per fire, not per row).
   */
  customCompartments: ReadonlyArray<CompartmentDefinition>;
  fire: ObserverFire;
  runInTx: Transactor;
  /**
   * Reads the pending rows, and the `memory`-category rules each row's
   * staging profile sees.
   */
  store: Pick<AgentStore, "getMemoryRules" | "getPendingMemories"> & RuleAccessStore;
}

export interface DrainPendingDeps extends ClassifyDeps {
  memory: Pick<MemoryProvider, "retainBatch">;
  store: Pick<
    AgentStore,
    "getPendingMemories" | "countPendingMemories" | "deletePendingMemories" | "getMemoryRules"
  > &
    RuleAccessStore;
}

export interface DrainPendingResult {
  drained: number;
  byNetwork: Record<string, number>;
  /** Rows a memory rule forbids, deleted without a retain. */
  withheld: number;
  /** Rows left pending for a first-party fire: see `ObserverFire.seesUserRules`. */
  deferredToFirstParty: number;
  /** Rows whose classification failed. They stay pending for a later drain that may classify them. */
  unclassified: number;
}

/**
 * A pending row with its assigned classification. `origin` is the pending
 * row's own, so each row of a batch is labelled independently of what
 * conversation triggered the drain.
 */
export interface ClassifiedRow {
  id: string;
  content: string;
  context: string | null;
  source: PendingMemorySource;
  origin: MemoryOrigin;
  skillName: string | null;
  tags: ClassifiedMemory;
}

export interface ClassifyPendingResult {
  /** Rows to retain. */
  successful: ClassifiedRow[];
  /** Ids of rows a memory rule forbids: deleted without a retain. */
  withheld: string[];
  byNetwork: Record<string, number>;
  /** Rows of the batch left pending for a first-party fire, no classification tried. */
  deferredToFirstParty: number;
  /** Rows whose classification failed. They stay pending for a later drain that may classify them. */
  unclassified: number;
}

/** The rows one drain classifies, and how many it leaves for a first-party fire. */
export interface PendingBatch {
  pending: ReadonlyArray<PendingMemory>;
  deferredToFirstParty: number;
}

/** A drain's batch as the Observer's steps pass it: the rows' ids. */
export interface PendingIdBatch {
  ids: string[];
  deferredToFirstParty: number;
}

/** A user's `custom_compartments` row. */
export interface StoredCompartment extends CompartmentDefinition {
  id: string;
}

/** A compartment without a name the user wrote: a core value, or the custom row's id. */
export type CompartmentRef =
  { kind: "core"; value: CoreCompartment } | { kind: "custom"; id: string };

/** A row to retain, by id, with the classifier's labels. */
export interface ClassifiedPending {
  id: string;
  tags: Omit<ClassifiedMemory, "compartment"> & { compartment: CompartmentRef };
}

/** `classifyPendingIds`' verdicts: ids and enums, no content and no name the user wrote. */
export interface PendingClassification {
  classified: ClassifiedPending[];
  /** Ids of rows a memory rule forbids: deleted without a retain. */
  withheld: string[];
  /** Rows of the batch left pending for a first-party fire, no classification tried. */
  deferredToFirstParty: number;
  /** Rows whose classification failed: they stay pending. A result recorded without it says nothing of them. */
  unclassified?: number;
}

/**
 * Subset of `PendingMemory` the classifier reads: `origin` and
 * `skillName`, which the retain stamps on each row, and `profileId`, whose
 * memory rules the classifier applies.
 */
export type ClassifierInput = Pick<
  PendingMemory,
  "id" | "content" | "context" | "source" | "profileId" | "origin" | "skillName"
>;

/**
 * Read the oldest `limit` rows the fire may classify. A first-party fire takes
 * every row of the user. A third-party fire takes only rows its own profile
 * staged, and none of those a user's rule its model can't see binds; it
 * counts the rest as deferred. The filter applies before the limit, so
 * deferred rows never fill a third-party fire's batch.
 */
export async function loadPendingBatch(
  fire: ObserverFire,
  limit: number | undefined,
  deps: { runInTx: Transactor; store: DrainPendingDeps["store"] },
): Promise<PendingBatch> {
  return deps.runInTx(async (tx) => {
    if (fire.seesUserRules) {
      return {
        pending: await deps.store.getPendingMemories(tx, fire.userId, limit),
        deferredToFirstParty: 0,
      };
    }
    const bindings = await loadMemoryRuleBindings(tx, deps.store, {
      profileIds: [fire.profileId],
      userId: fire.userId,
    });
    const rules = bindings(fire.profileId);
    const filter: PendingMemoryFilter = {
      stagedBy: fire.profileId,
      ...(bindsUnseenUserRule(rules, fire.seesUserRules) && { sources: ["migration"] as const }),
    };
    const pending = await deps.store.getPendingMemories(tx, fire.userId, limit, filter);
    const all = await deps.store.countPendingMemories(tx, fire.userId);
    const eligible = await deps.store.countPendingMemories(tx, fire.userId, filter);
    const deferredToFirstParty = all - eligible;
    if (deferredToFirstParty > 0) {
      logger.info(
        { ...fire, deferredToFirstParty },
        "pending rows left for a first-party fire — a third-party profile's model doesn't classify them",
      );
    }
    return { pending, deferredToFirstParty };
  });
}

/**
 * Run the classifier prompt over a batch of pending rows. A `live_retain` or
 * `skill` row is classified under the `memory`-category rules its staging
 * profile sees, and withheld when one forbids it; a `migration` row is a
 * restaged memory and passes. A row a third-party fire may not classify (as
 * `loadPendingBatch` filters, for a batch read without that filter) is
 * deferred. Single-row failures are counted, not propagated.
 */
export async function classifyPendingMemories(
  pending: ReadonlyArray<ClassifierInput>,
  deps: ClassifyDeps,
): Promise<ClassifyPendingResult> {
  const { fire } = deps;
  const customNames = deps.customCompartments.map((c) => c.name);
  const schemas = {
    plain: buildClassifiedMemorySchema(customNames),
    withholding: buildWithholdingClassifiedMemorySchema(customNames),
  };
  const rulesOf = await loadMemoryRules(pending, deps);
  const [deferred, classifiable] = R.partition(pending, (p) => {
    if (fire.seesUserRules) return false;
    return p.profileId !== fire.profileId || bindsUnseenUserRule(rulesOf(p), fire.seesUserRules);
  });
  if (deferred.length > 0) {
    logger.info(
      { ...fire, pendingIds: deferred.map((p) => p.id) },
      "pending rows left for a first-party fire — a third-party profile's model doesn't classify them",
    );
  }
  const classified: Array<ClassifiedOutcome | null> = [];
  for (const chunk of R.chunk(classifiable, CLASSIFIER_CONCURRENCY)) {
    classified.push(
      ...(await Promise.all(chunk.map((p) => classifyOne(p, rulesOf(p), schemas, deps)))),
    );
  }
  const [withheldOutcomes, retained] = R.partition(
    R.filter(classified, (c) => c !== null),
    (c) => c.withhold,
  );
  const successful = retained.map((c) => c.row);
  const byNetwork = R.countBy(successful, (c) => c.tags.network);
  return {
    successful,
    withheld: withheldOutcomes.map((c) => c.row.id),
    byNetwork,
    deferredToFirstParty: deferred.length,
    unclassified: classified.filter((c) => c === null).length,
  };
}

/**
 * The memory rules each row is classified under, from one read: none for a
 * `migration` row or one with no staging profile, its staging profile's for
 * the rest.
 */
async function loadMemoryRules(
  pending: ReadonlyArray<ClassifierInput>,
  deps: Pick<ClassifyDeps, "fire" | "runInTx" | "store">,
): Promise<(p: ClassifierInput) => ReadonlyArray<MemoryRule>> {
  const { userId } = deps.fire;
  const stagerOf = (p: ClassifierInput) => (p.source === "migration" ? null : p.profileId);
  const profileIds = pending.map(stagerOf).filter(R.isNonNull);
  if (profileIds.length === 0) return () => [];
  const bindings = await deps.runInTx((tx) =>
    loadMemoryRuleBindings(tx, deps.store, { profileIds, userId }),
  );
  return (p) => {
    const stager = stagerOf(p);
    return stager === null ? [] : bindings(stager);
  };
}

/** The reference to a compartment the classifier's schema allowed, so one of `customs` or core. */
function compartmentRef(name: string, customs: ReadonlyArray<StoredCompartment>): CompartmentRef {
  if (isCoreCompartment(name)) return { kind: "core", value: name };
  const custom = customs.find((c) => c.name === name);
  if (custom === undefined) throw new Error("classified under a compartment outside the schema");
  return { kind: "custom", id: custom.id };
}

/** The compartment's name, or null once its custom row is gone. */
function compartmentName(
  ref: CompartmentRef,
  customs: ReadonlyArray<{ id: string; name: string }>,
): string | null {
  return match(ref)
    .with({ kind: "core" }, ({ value }) => value)
    .with({ kind: "custom" }, ({ id }) => customs.find((c) => c.id === id)?.name ?? null)
    .exhaustive();
}

/**
 * Read the batch's rows again by id and classify them, returning ids and
 * enums only. A row deleted since the batch was read is absent, so not
 * classified.
 */
export async function classifyPendingIds(
  deps: Omit<ClassifyDeps, "customCompartments"> & {
    customCompartments: ReadonlyArray<StoredCompartment>;
  },
  args: { ids: ReadonlyArray<string> },
): Promise<PendingClassification> {
  const pending = await deps.runInTx((tx) =>
    deps.store.getPendingMemories(tx, deps.fire.userId, undefined, { ids: args.ids }),
  );
  const result = await classifyPendingMemories(pending, deps);
  return {
    classified: result.successful.map(({ id, tags }) => ({
      id,
      tags: { ...tags, compartment: compartmentRef(tags.compartment, deps.customCompartments) },
    })),
    withheld: result.withheld,
    deferredToFirstParty: result.deferredToFirstParty,
    unclassified: result.unclassified,
  };
}

/**
 * Read the classified rows again by id and retain them with their labels,
 * returning the ids retained. A row deleted since, by another fire's drain,
 * is not retained again or returned, and neither is one whose custom
 * compartment was deleted since: it stays pending, and the next drain
 * classifies it under the compartments left. Each row is retained under its id as the
 * document id, so a re-run replaces the documents it wrote.
 */
export async function retainClassifiedPending(
  deps: {
    runInTx: Transactor;
    store: Pick<AgentStore, "getPendingMemories" | "listCustomCompartments">;
    memory: Pick<MemoryProvider, "retainBatch">;
  },
  args: { userId: string; rows: ReadonlyArray<ClassifiedPending> },
): Promise<string[]> {
  const tags = new Map(args.rows.map((r) => [r.id, r.tags]));
  const { pending, customs } = await deps.runInTx(async (tx) => ({
    pending: await deps.store.getPendingMemories(tx, args.userId, undefined, {
      ids: [...tags.keys()],
    }),
    customs: await deps.store.listCustomCompartments(tx, args.userId),
  }));
  const rows = pending.flatMap((p): ClassifiedRow[] => {
    const labels = tags.get(p.id);
    if (labels === undefined) return [];
    const compartment = compartmentName(labels.compartment, customs);
    return compartment === null
      ? []
      : [
          {
            id: p.id,
            content: p.content,
            context: p.context,
            source: p.source,
            origin: p.origin,
            skillName: p.skillName,
            tags: { ...labels, compartment },
          },
        ];
  });
  if (rows.length > 0) await deps.memory.retainBatch(args.userId, buildRetainItems(rows));
  return rows.map((r) => r.id);
}

/**
 * Map classified rows to `RetainBatchItem`s. `metadata.source` carries the
 * staging origin so live retains, skill writes and migrations stay
 * distinguishable from turn extractions; `metadata.skill` names the
 * skill on a `skill` row.
 *
 * Each row keeps the origin recorded when it was staged, whichever profile the
 * drain fires under. One of unknown origin is retained without an origin tag, which
 * hides it from every profile.
 */
export function buildRetainItems(rows: ReadonlyArray<ClassifiedRow>): RetainBatchItem[] {
  return rows.map((r) => ({
    content: r.content,
    documentId: r.id,
    ...(r.context !== null && { context: r.context }),
    ...memoryLabels(r.tags, r.origin),
    metadata: {
      source: r.source,
      ...(r.skillName !== null && { skill: r.skillName }),
    },
  }));
}

export async function drainPendingMemories(deps: DrainPendingDeps): Promise<DrainPendingResult> {
  const { userId } = deps.fire;
  const batch = await loadPendingBatch(deps.fire, undefined, deps);
  if (batch.pending.length === 0) {
    logger.debug({ userId }, "no pending memories to drain");
    return {
      drained: 0,
      byNetwork: {},
      withheld: 0,
      deferredToFirstParty: batch.deferredToFirstParty,
      unclassified: 0,
    };
  }

  const classified = await classifyPendingMemories(batch.pending, deps);
  const { successful, withheld, byNetwork, unclassified } = classified;
  const deferredToFirstParty = batch.deferredToFirstParty + classified.deferredToFirstParty;

  if (successful.length === 0 && withheld.length === 0) {
    if (unclassified > 0) {
      logger.warn({ userId, pendingCount: batch.pending.length }, "no pending row classified");
    }
    return { drained: 0, byNetwork: {}, withheld: 0, deferredToFirstParty, unclassified };
  }

  if (successful.length > 0) {
    await deps.memory.retainBatch(userId, buildRetainItems(successful));
  }
  await deps.runInTx((tx) =>
    deps.store.deletePendingMemories(tx, [...successful.map((c) => c.id), ...withheld]),
  );

  logger.info(
    {
      drained: successful.length,
      withheld: withheld.length,
      deferredToFirstParty,
      unclassified,
      byNetwork,
      userId,
    },
    "pending memory drain complete",
  );

  return {
    drained: successful.length,
    byNetwork,
    withheld: withheld.length,
    deferredToFirstParty,
    unclassified,
  };
}
interface ClassifiedOutcome {
  row: ClassifiedRow;
  /** A listed memory rule forbids storing the row. */
  withhold: boolean;
}

async function classifyOne(
  p: ClassifierInput,
  rules: ReadonlyArray<MemoryRule>,
  schemas: {
    plain: ReturnType<typeof buildClassifiedMemorySchema>;
    withholding: ReturnType<typeof buildWithholdingClassifiedMemorySchema>;
  },
  deps: Pick<ClassifyDeps, "provider" | "model" | "customCompartments">,
): Promise<ClassifiedOutcome | null> {
  const memoryRules = rules.map((r) => r.rule);
  const request = {
    provider: deps.provider,
    model: deps.model,
    system: buildPendingClassificationPrompt(deps.customCompartments, memoryRules),
    messages: [{ role: "user" as const, content: formatForClassifier(p) }],
    name: "pending-memory-classification",
    repair: {},
  };
  try {
    const { withhold, ...tags } =
      memoryRules.length > 0
        ? (await chatTyped({ ...request, schema: schemas.withholding })).data
        : { ...(await chatTyped({ ...request, schema: schemas.plain })).data, withhold: false };
    const row: ClassifiedRow = {
      id: p.id,
      content: p.content,
      context: p.context,
      source: p.source,
      origin: p.origin,
      skillName: p.skillName,
      tags,
    };
    if (withhold) {
      // The fact itself stays out of the log, as every other drain log keeps it.
      logger.info(
        {
          pendingId: p.id,
          source: p.source,
          ...(typeof p.skillName === "string" && { skill: p.skillName }),
          memoryRules,
        },
        "pending memory withheld by a memory rule — deleted without a retain",
      );
    }
    return { row, withhold };
  } catch (err) {
    logger.warn(
      { err: loggableError(err), pendingId: p.id },
      "pending classification failed — row left in table",
    );
    return null;
  }
}

function formatForClassifier(p: ClassifierInput): string {
  if (p.context !== null && p.context.length > 0) {
    return `Fact: ${p.content}\nContext: ${p.context}`;
  }
  return `Fact: ${p.content}`;
}
