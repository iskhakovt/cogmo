/**
 * Give every document of a bank its decided origin and have its observations
 * rebuilt from the corrected facts (design/memory.md → Repairing older
 * memories).
 *
 * Nothing records progress but the bank: a run reads what is left to do from
 * it, so one that died is finished by running it again. The repair is done only
 * when the settled bank verifies, never when its last request returned.
 */

import { err, ok, type Result } from "neverthrow";
import type { MemoryBank } from "../../memory/memory-bank.js";
import type { Decision } from "./decisions.js";
import { type Inventory, readQuietBank } from "./inventory.js";
import { type PlanError, planRepair, type RepairPlan } from "./plan-repair.js";
import { factsToClear, type RepairIssue, verifyRepair } from "./verify-repair.js";

/** How often stale observations are cleared before the repair gives up on them. */
const CLEAR_ROUNDS = 3;

/** How many polls in a row may find a quiet bank with facts left, each asking for them again. */
const IDLE_POLLS = 5;

export interface RepairDeps {
  bank: MemoryBank;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Told what the repair is doing, in counts. */
  progress: (line: string) => void;
}

export interface RepairArgs {
  audited: Inventory;
  classes: Inventory["classes"];
  decisions: ReadonlyArray<Decision>;
  /** How long the bank may take to settle, each time it is waited for. */
  settleMs: number;
  pollMs: number;
}

export type RepairError =
  | PlanError
  /** Something else is writing, or Hindsight hasn't finished. */
  | { kind: "busy" }
  | { kind: "not_settled"; openOperations: number; waitingFacts: number; failedFacts: number }
  | { kind: "not_verified"; issues: ReadonlyArray<RepairIssue> };

export interface Repaired {
  relabelled: number;
  /** The facts left without an origin on purpose. */
  withheldFactIds: ReadonlyArray<string>;
}

/** What a repair would change. */
export async function previewRepair(
  deps: Pick<RepairDeps, "bank">,
  args: Pick<RepairArgs, "audited" | "classes" | "decisions">,
): Promise<Result<RepairPlan, PlanError | { kind: "busy" }>> {
  const current = await readQuietBank(deps.bank, args.audited.userId);
  if (current === null) return err({ kind: "busy" });
  return planRepair({ ...args, current });
}

export async function repairBank(
  deps: RepairDeps,
  args: RepairArgs,
): Promise<Result<Repaired, RepairError>> {
  const { bank, progress } = deps;
  const bankId = args.audited.userId;
  // What an earlier run started may still be running.
  const quiet = await waitForOperations(deps, args, bankId);
  if (quiet.isErr()) return err(quiet.error);

  const plan = planRepair({ ...args, current: await bank.read(bankId) });
  if (plan.isErr()) return err(plan.error);
  const { targets, relabel } = plan.value;
  progress(`Relabelling ${relabel.length} of ${targets.size} documents.`);
  for (const { documentId, steps } of relabel) {
    for (const tags of steps) await bank.relabelDocument(bankId, documentId, tags);
  }

  for (let round = 0; ; round++) {
    const settled = await settle(deps, args, bankId);
    if (settled.isErr()) return err(settled.error);
    const current = await bank.read(bankId);
    const stale = factsToClear(current);
    if (stale.length === 0 || round === CLEAR_ROUNDS) {
      const issues = verifyRepair(args.audited, current, targets);
      if (issues.length > 0) return err({ kind: "not_verified", issues });
      // An operation accepted since the read could change what was verified.
      if ((await bank.countOpenOperations(bankId)) > 0) return err({ kind: "busy" });
      const withheld = current.facts.filter(
        (f) => f.documentId !== null && targets.get(f.documentId) === null,
      );
      return ok({ relabelled: relabel.length, withheldFactIds: withheld.map((f) => f.id) });
    }
    progress(`Rebuilding the observations of ${stale.length} facts.`);
    for (const factId of stale) await bank.clearObservations(bankId, factId);
  }
}

type NotSettled = Extract<RepairError, { kind: "not_settled" }>;

async function waitForOperations(
  deps: RepairDeps,
  args: RepairArgs,
  bankId: string,
): Promise<Result<void, NotSettled>> {
  const deadline = deps.now() + args.settleMs;
  for (;;) {
    const open = await deps.bank.countOpenOperations(bankId);
    if (open === 0) return ok(undefined);
    if (deps.now() >= deadline) return err(await notSettled(deps, bankId, open));
    await deps.sleep(args.pollMs);
  }
}

/**
 * Wait until no operation is open and every fact is consolidated. Hindsight
 * accepts a relabel even when it fails to submit the consolidation, and a fact
 * can fail one, so a quiet bank with facts left is asked again.
 */
async function settle(
  deps: RepairDeps,
  args: RepairArgs,
  bankId: string,
): Promise<Result<void, NotSettled>> {
  const deadline = deps.now() + args.settleMs;
  let fewest = Number.POSITIVE_INFINITY;
  let idle = 0;
  for (;;) {
    const open = await deps.bank.countOpenOperations(bankId);
    if (open === 0) {
      const left = (await deps.bank.read(bankId)).facts.filter((f) => f.consolidation !== "done");
      if (left.length === 0) return ok(undefined);
      idle = left.length < fewest ? 1 : idle + 1;
      fewest = Math.min(fewest, left.length);
      if (idle > IDLE_POLLS) return err(await notSettled(deps, bankId, open));
      deps.progress(`Asking Hindsight to consolidate ${left.length} facts.`);
      await deps.bank.consolidate(bankId);
    }
    if (deps.now() >= deadline) return err(await notSettled(deps, bankId, open));
    await deps.sleep(args.pollMs);
  }
}

async function notSettled(
  deps: Pick<RepairDeps, "bank">,
  bankId: string,
  openOperations: number,
): Promise<NotSettled> {
  const { facts } = await deps.bank.read(bankId);
  return {
    kind: "not_settled",
    openOperations,
    waitingFacts: facts.filter((f) => f.consolidation === "pending").length,
    failedFacts: facts.filter((f) => f.consolidation === "failed").length,
  };
}
