/**
 * Give every document of a bank its decided origin and have all its observations
 * rebuilt from the corrected facts (design/memory.md → Repairing older
 * memories).
 *
 * A run reads which labels are left to correct from the bank, so one that died
 * is finished by running it again. The repair is done only when the settled bank
 * verifies, never when its last request returned.
 */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import type { BankOperations, MemoryBank } from "../../memory/memory-bank.js";
import { type Decision, decide, decisionOn } from "./decisions.js";
import { type Inventory, type NotQuiet, notQuiet, readQuietBank } from "./inventory.js";
import { type PlanError, planRepair, type RepairPlan } from "./plan-repair.js";
import { type RepairIssue, verifyRepair } from "./verify-repair.js";

/** How many polls in a row may find a quiet bank with facts left, each asking for them again. */
const IDLE_POLLS = 5;

/** What a repair writes down before it relies on it, beside the owner's decisions. */
export interface RepairJournal {
  /** Keep a decision the repair acts on, so that it outlasts the content it was made on. */
  recordDecision(decision: Decision): Promise<void>;
  /** Whether every observation was deleted since the last label of this audit's bank changed. */
  areObservationsCleared(): Promise<boolean>;
  setObservationsCleared(cleared: boolean): Promise<void>;
}

export interface RepairDeps {
  bank: MemoryBank;
  journal: RepairJournal;
  /**
   * Record as done each write cogmo still owes for a document the bank holds.
   * Made again after the repair, it would put the writer's origin back.
   */
  settleOwedWrites: (documentIds: ReadonlyArray<string>) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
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
  | NotQuiet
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
): Promise<Result<RepairPlan, PlanError | NotQuiet>> {
  const current = await readQuietBank(deps.bank, args.audited.userId);
  return current.isErr() ? err(current.error) : planRepair({ ...args, current: current.value });
}

export async function repairBank(
  deps: RepairDeps,
  args: RepairArgs,
): Promise<Result<Repaired, RepairError>> {
  const { bank, journal, progress } = deps;
  const bankId = args.audited.userId;
  // What an earlier run started may still be running.
  const quiet = await waitForOperations(deps, args, bankId);
  if (quiet.isErr()) return err(quiet.error);

  const found = await readQuietBank(bank, bankId);
  if (found.isErr()) return err(found.error);
  const plan = planRepair({ ...args, current: found.value });
  if (plan.isErr()) return err(plan.error);
  const { targets, relabel } = plan.value;
  await deps.settleOwedWrites(found.value.documents.map((d) => d.id));
  progress(`Relabelling ${relabel.length} of ${targets.size} documents.`);
  if (relabel.length > 0) {
    await journal.setObservationsCleared(false);
    await recordTargets(deps, args.decisions, plan.value);
  }
  for (const { documentId, steps } of relabel) {
    for (const tags of steps) {
      const relabelled = await bank.relabelDocument(bankId, documentId, tags);
      if (relabelled.isErr()) return err(relabelled.error);
    }
  }

  if (!(await journal.areObservationsCleared())) {
    const cleared = await clearObservations(deps, args, bankId);
    if (cleared.isErr()) return err(cleared.error);
  }
  const settled = await settle(deps, args, bankId);
  if (settled.isErr()) return err(settled.error);
  const final = await readQuietBank(bank, bankId);
  if (final.isErr()) return err(final.error);
  const issues = verifyRepair(args.audited, final.value, targets);
  if (issues.length > 0) return err({ kind: "not_verified", issues });
  const withheld = final.value.facts.filter(
    (f) => f.documentId !== null && targets.get(f.documentId) === null,
  );
  return ok({ relabelled: relabel.length, withheldFactIds: withheld.map((f) => f.id) });
}

/**
 * Write down the origin of each document about to be relabelled that no
 * decision covers. Whatever replaces one under its id takes on the label
 * without having been seen, and a later audit then finds it changed since.
 */
async function recordTargets(
  { journal, now }: RepairDeps,
  decisions: ReadonlyArray<Decision>,
  { documents, targets, relabel }: RepairPlan,
): Promise<void> {
  const moving = new Set(relabel.map((r) => r.documentId));
  const uncovered = documents.filter(
    (d) => moving.has(d.id) && decisionOn(d, decisions).kind === "none",
  );
  const byOrigin = R.groupBy(uncovered, (d) => targets.get(d.id) ?? undefined);
  for (const [origin, some] of R.entries(byOrigin)) {
    await journal.recordDecision(decide(some, origin, now()));
  }
}

/**
 * Delete every observation once every label is right. Consolidation gives its
 * model the observations of the same scope with the text of their sources, so
 * one that names a source of another origin can hand that text on to an
 * observation that names none, which no check of tags and sources finds.
 */
async function clearObservations(
  deps: RepairDeps,
  args: RepairArgs,
  bankId: string,
): Promise<Result<void, RepairError>> {
  const deadline = deps.now().getTime() + args.settleMs;
  deps.progress("Deleting every observation, to have them rebuilt from the corrected facts.");
  for (;;) {
    const quiet = await waitForOperations(deps, args, bankId);
    if (quiet.isErr()) return err(quiet.error);
    const cleared = await deps.bank.clearObservations(bankId);
    if (cleared.isErr()) return err(cleared.error);
    // A consolidation that read an observation before the delete can write one
    // after it. Its operation was there by the delete, whatever the wait saw.
    const after = await deps.bank.readOperations(bankId);
    if (after.isErr()) return err(after.error);
    if (R.isDeepEqual(after.value, quiet.value)) break;
    if (deps.now().getTime() >= deadline) {
      return err(await notSettled(deps, bankId, after.value.open));
    }
  }
  await deps.journal.setObservationsCleared(true);
  return ok(undefined);
}

type NotSettled = NotQuiet | Extract<RepairError, { kind: "not_settled" }>;

/** Wait until no operation is open. A poll that fails is taken again until the time is up. */
async function waitForOperations(
  deps: RepairDeps,
  args: RepairArgs,
  bankId: string,
): Promise<Result<BankOperations, NotSettled>> {
  const deadline = deps.now().getTime() + args.settleMs;
  for (;;) {
    const operations = await deps.bank.readOperations(bankId);
    if (operations.isOk() && operations.value.open === 0) return ok(operations.value);
    if (deps.now().getTime() >= deadline) {
      return err(
        operations.isErr()
          ? operations.error
          : await notSettled(deps, bankId, operations.value.open),
      );
    }
    await deps.sleep(args.pollMs);
  }
}

/**
 * Wait until no operation is open and every fact is consolidated. Hindsight accepts a relabel even when it fails to
 * submit the consolidation, and a fact can fail one, so a quiet bank with facts
 * left is asked again. A request that fails is made again until the time is up.
 */
async function settle(
  deps: RepairDeps,
  args: RepairArgs,
  bankId: string,
): Promise<Result<void, NotSettled>> {
  const deadline = deps.now().getTime() + args.settleMs;
  let fewest = Number.POSITIVE_INFINITY;
  let idle = 0;
  for (;;) {
    const open = (await deps.bank.readOperations(bankId)).map((o) => o.open);
    let failure: NotQuiet | null = open.isErr() ? open.error : null;
    if (open.isOk() && open.value === 0) {
      const contents = await deps.bank.read(bankId);
      if (contents.isErr()) {
        failure = notQuiet(contents.error);
      } else {
        const left = contents.value.facts.filter((f) => f.consolidation !== "done").length;
        if (left === 0) return ok(undefined);
        idle = left < fewest ? 1 : idle + 1;
        fewest = Math.min(fewest, left);
        if (idle > IDLE_POLLS) return err(await notSettled(deps, bankId, 0));
        deps.progress(`Asking Hindsight to consolidate ${left} facts.`);
        const asked = await deps.bank.consolidate(bankId);
        if (asked.isErr()) failure = asked.error;
      }
    }
    if (deps.now().getTime() >= deadline) {
      return err(failure ?? (await notSettled(deps, bankId, open.unwrapOr(0))));
    }
    await deps.sleep(args.pollMs);
  }
}

async function notSettled(
  deps: Pick<RepairDeps, "bank">,
  bankId: string,
  openOperations: number,
): Promise<NotSettled> {
  const contents = await deps.bank.read(bankId);
  if (contents.isErr()) return notQuiet(contents.error);
  const { facts } = contents.value;
  return {
    kind: "not_settled",
    openOperations,
    waitingFacts: facts.filter((f) => f.consolidation === "pending").length,
    failedFacts: facts.filter((f) => f.consolidation === "failed").length,
  };
}
