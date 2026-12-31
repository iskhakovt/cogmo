/**
 * `cogmo memory` — check who a user's stored memories come from, record the
 * owner's word where nothing says, and repair the bank to match. See
 * design/memory.md → Repairing older memories, and deploy.md for the procedure.
 *
 * Prints ids, tags, counts and dates. Memory text only ever goes to a file in
 * the audit's private directory.
 */

import { createHash } from "node:crypto";
import { command, flag, option, subcommands } from "cmd-ts";
import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { type AuditDeps, auditBank, registryOf } from "../agent/memory-repair/audit-bank.js";
import { AuditDir, type AuditDirError } from "../agent/memory-repair/audit-dir.js";
import {
  type Decision,
  type DocumentDecision,
  decide,
  decisionOn,
  parseOrigin,
} from "../agent/memory-repair/decisions.js";
import type { Inventory } from "../agent/memory-repair/inventory.js";
import { liveOrigins } from "../agent/memory-repair/origins.js";
import type { PlanError } from "../agent/memory-repair/plan-repair.js";
import {
  previewRepair,
  type RepairDeps,
  type RepairError,
  repairBank,
} from "../agent/memory-repair/repair-bank.js";
import {
  groupDocuments,
  type ReviewedDocument,
  type ReviewGroup,
  reviewDocuments,
} from "../agent/memory-repair/review.js";
import {
  type SettleOwedWritesDeps,
  settleOwedWrites,
} from "../agent/memory-repair/settle-owed-writes.js";
import type { AgentStore } from "../agent/store/index.js";
import { identifier, intAtLeast, optionalOption, uuid } from "./args.js";
import { type CliIo, EXIT_USAGE, type LoadDeps } from "./run.js";

export interface MemoryCliDeps extends Omit<AuditDeps, "store" | "bank"> {
  store: AuditDeps["store"] & SettleOwedWritesDeps["store"] & Pick<AgentStore, "listUsers">;
  bank: RepairDeps["bank"];
  sleep: RepairDeps["sleep"];
}

const POLL_MS = 5_000;
const DEFAULT_TIMEOUT_MINUTES = 60;
/** How many ids of one kind an answer lists before it only counts them. */
const IDS_SHOWN = 20;

const dir = option({
  long: "dir",
  type: identifier("dir"),
  description: "The audit's private directory. It holds memory text: keep it off shared storage.",
});
const group = optionalOption({
  long: "group",
  type: identifier("group"),
  description: "A group `audit` listed.",
});
const document = optionalOption({
  long: "document",
  type: identifier("document-id"),
  description: "One document, as `review` lists it: its id, `@` and a digest of what it held.",
});

export function memoryCli(io: CliIo, loadDeps: LoadDeps<MemoryCliDeps>) {
  return subcommands({
    name: "memory",
    description: "Check and repair who the stored memories come from. Stop `cogmo serve` first.",
    cmds: {
      audit: command({
        name: "audit",
        description:
          "Save an inventory of a user's memories and list them in groups by what is known of their origin. Changes nothing.",
        args: {
          dir,
          user: optionalOption({
            long: "user",
            type: uuid("user-id"),
            description: "Whose memories, where there are several users.",
          }),
        },
        handler: async (args) => audit(args, await loadDeps(), io),
      }),
      review: command({
        name: "review",
        description:
          "List a group's or a document's ids and dates, and write its text to a new file in the audit's directory.",
        args: { dir, group, document },
        handler: async (args) => review(args, await loadDeps(), io),
      }),
      decide: command({
        name: "decide",
        description:
          "Record where documents come from. A later decision on a document replaces an earlier one. Changes no memory.",
        args: {
          dir,
          group,
          document,
          undecided: flag({
            long: "undecided",
            description: "Every document that still needs a decision. Only with --origin withhold.",
          }),
          origin: option({
            long: "origin",
            type: identifier("origin"),
            description:
              "`unclassed`, `class:<name>`, or `withhold`: keep the memory and show it to no profile.",
          }),
        },
        handler: async (args) => decideOn(args, await loadDeps(), io),
      }),
      repair: command({
        name: "repair",
        description:
          "Say what the decisions change. With --apply, change it, wait for Hindsight to rebuild its observations, and check every row. Run it again to finish an interrupted run.",
        args: {
          dir,
          apply: flag({ long: "apply", description: "Make the changes." }),
          timeoutMinutes: optionalOption({
            long: "timeout-minutes",
            type: intAtLeast(1),
            description: `How long to wait for Hindsight each time it has work (default ${DEFAULT_TIMEOUT_MINUTES}).`,
          }),
        },
        handler: async (args) => repair(args, await loadDeps(), io),
      }),
    },
  });
}

interface AuditState {
  files: AuditDir;
  inventory: Inventory;
  decisions: ReadonlyArray<Decision>;
  documents: ReadonlyArray<ReviewedDocument>;
}

async function openAudit(path: string): Promise<Result<AuditState, AuditDirError>> {
  const opened = await AuditDir.open(path);
  if (opened.isErr()) return err(opened.error);
  const files = opened.value;
  const inventory = await files.latestInventory();
  if (inventory.isErr()) return err(inventory.error);
  const decisions = await files.decisions();
  if (decisions.isErr()) return err(decisions.error);
  return ok({
    files,
    inventory: inventory.value,
    decisions: decisions.value,
    documents: reviewDocuments(inventory.value, decisions.value),
  });
}

async function audit(
  args: { dir: string; user: string | undefined },
  deps: MemoryCliDeps,
  io: CliIo,
): Promise<number> {
  const users = await deps.runInTx((tx) => deps.store.listUsers(tx));
  const [only, ...others] = args.user === undefined ? users : users.filter(isUser(args.user));
  if (only === undefined || others.length > 0) {
    io.err(
      only === undefined
        ? "error: no such user"
        : `error: there are several users, pick one with --user: ${users.map((u) => u.id).join(", ")}`,
    );
    return 1;
  }
  const files = await AuditDir.create(args.dir);
  if (files.isErr()) return dirError(files.error, io);
  const taken = await auditBank(deps, only.id);
  if (taken.isErr()) return repairError(taken.error, io);
  const inventory = taken.value;
  const decisions = await files.value.decisions();
  if (decisions.isErr()) return dirError(decisions.error, io);
  const file = await files.value.saveInventory(inventory);
  io.out(
    `${inventory.documents.length} documents, ${inventory.facts.length} facts, ${inventory.observations.length} observations of user ${only.id}: ${file}`,
  );

  const documents = reviewDocuments(inventory, decisions.value);
  const groups = groupDocuments(documents);
  if (groups.length > 0) {
    io.out(
      "group\tdocuments\tfacts\tproblem\torigins\tsource\twritten\tbefore oldest class\tspeakers\tdecided",
    );
  }
  for (const g of groups) io.out(groupLine(g, decisions.value));
  const left = undecided(documents, decisions.value).length;
  io.out(
    left === 0
      ? "Every document has an origin or a decision. `cogmo memory repair` says what a repair changes."
      : `${left} document(s) need a decision: \`cogmo memory review\` shows a group, \`cogmo memory decide\` records where it comes from.`,
  );
  return 0;
}

function isUser(id: string): (user: { id: string }) => boolean {
  return (user) => user.id === id;
}

function groupLine(g: ReviewGroup, decisions: ReadonlyArray<Decision>): string {
  const dates = R.map(g.documents, (d) => d.createdAt)
    .filter((d) => d !== null)
    .sort();
  const days = R.unique([dates.at(0), dates.at(-1)].filter(R.isDefined).map((d) => d.slice(0, 10)));
  const decided = R.countBy(g.documents, (d) => decisionText(decisionOn(d, decisions)));
  return [
    g.id,
    g.documents.length,
    R.sumBy(g.documents, (d) => d.facts.length),
    g.problem ?? "-",
    g.origins.join(" ") || "-",
    g.source || "-",
    days.join("..") || "-",
    g.beforeClasses ? "yes" : "no",
    g.speakers.join(" ") || "-",
    R.entries(decided)
      .map(([word, n]) => (n === g.documents.length ? word : `${word} (${n})`))
      .join(", "),
  ].join("\t");
}

function decisionText(decision: DocumentDecision): string {
  return match(decision)
    .with({ kind: "none" }, () => "-")
    .with({ kind: "outdated" }, () => "changed since")
    .with({ kind: "withheld" }, () => "withhold")
    .with({ kind: "origin" }, ({ origin }) => origin)
    .exhaustive();
}

function undecided(
  documents: ReadonlyArray<ReviewedDocument>,
  decisions: ReadonlyArray<Decision>,
): ReadonlyArray<ReviewedDocument> {
  return documents.filter((d) =>
    match(decisionOn(d, decisions))
      .with({ kind: P.union("none", "outdated") }, () => d.problem !== null)
      .with({ kind: P.union("withheld", "origin") }, () => false)
      .exhaustive(),
  );
}

/** A document as it was reviewed. One changed since has another reference. */
function referenceOf(d: ReviewedDocument): string {
  return `${d.id}@${d.digest.slice(0, 12)}`;
}

interface Selection {
  group: string | undefined;
  document: string | undefined;
}

/**
 * The documents a command names, or null once it has said why there are none. A
 * group's id and a document's reference both cover the content, so a command
 * never reaches what another audit found since under the same name.
 */
function selected(
  { group, document }: Selection,
  documents: ReadonlyArray<ReviewedDocument>,
  io: CliIo,
): ReadonlyArray<ReviewedDocument> | null {
  const found =
    group !== undefined
      ? groupDocuments(documents).find((g) => g.id === group)?.documents
      : documents.filter((d) => referenceOf(d) === document);
  if (found !== undefined && found.length > 0) return found;
  io.err(
    `error: the last audit has no ${group !== undefined ? `group ${group}` : `document ${document}`}. Take the name from it, or from a review of it`,
  );
  return null;
}

async function review(
  args: { dir: string } & Selection,
  deps: Pick<MemoryCliDeps, "bank">,
  io: CliIo,
): Promise<number> {
  if ((args.group === undefined) === (args.document === undefined)) {
    io.err("error: give either --group or --document");
    return EXIT_USAGE;
  }
  const state = await openAudit(args.dir);
  if (state.isErr()) return dirError(state.error, io);
  const { files, inventory, documents, decisions } = state.value;
  const chosen = selected(args, documents, io);
  if (chosen === null) return 1;

  io.out("document\tfacts\tproblem\torigins\twritten\tdecided");
  for (const d of chosen) {
    io.out(
      [
        referenceOf(d),
        d.facts.length,
        d.problem ?? "-",
        d.origins.join(" ") || "-",
        d.createdAt ?? "-",
        decisionText(decisionOn(d, decisions)),
      ].join("\t"),
    );
  }
  const texts: string[] = [];
  for (const d of chosen) {
    const source = await deps.bank.readDocument(inventory.userId, d.id);
    if (source.isErr()) return repairError(source.error, io);
    if (source.value.contentHash !== d.contentHash) {
      return repairError({ kind: "changed_since_audit", ids: [d.id] }, io);
    }
    texts.push(documentText(d, source.value.text));
  }
  const name = args.group ?? sha8(chosen.map((d) => `${d.id} ${d.digest}`).join());
  const written = await files.writeText(`review-${name}.txt`, texts.join("\n"));
  if (written.isErr()) return dirError(written.error, io);
  io.out(`The text is in ${written.value}`);
  return 0;
}

function sha8(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/** All a reader could be told of a document: its facts, what was said beside them, and its text. */
function documentText(d: ReviewedDocument, source: string | null): string {
  const indented = (text: string) => text.replaceAll("\n", "\n    ");
  const facts = d.facts.map((f) => {
    const when = f.occurredStart ?? f.mentionedAt ?? "no date";
    return `  ${f.id}  ${when}  ${f.tags.join(" ") || "no tags"}\n    ${indented(f.text)}${
      f.context === null ? "" : `\n    context: ${indented(f.context)}`
    }${R.isEmpty(f.metadata) ? "" : `\n    metadata: ${JSON.stringify(f.metadata)}`}${
      R.isEmpty(f.entities) ? "" : `\n    names: ${JSON.stringify(f.entities)}`
    }`;
  });
  return [
    `${referenceOf(d)}  written ${d.createdAt ?? "at an unknown time"}`,
    ...facts,
    `  source text\n    ${indented(source ?? "not kept by Hindsight")}`,
    "",
  ].join("\n");
}

async function decideOn(
  args: { dir: string; undecided: boolean; origin: string } & Selection,
  deps: MemoryCliDeps,
  io: CliIo,
): Promise<number> {
  const given = [args.group !== undefined, args.document !== undefined, args.undecided];
  if (given.filter(Boolean).length !== 1) {
    io.err("error: give one of --group, --document and --undecided");
    return EXIT_USAGE;
  }
  const parsed = parseOrigin(args.origin);
  if (parsed === null) {
    io.err(`error: --origin is unclassed, class:<name> or withhold, got "${args.origin}"`);
    return EXIT_USAGE;
  }
  const { origin } = parsed;
  if (args.undecided && origin !== null) {
    io.err("error: --undecided takes only --origin withhold; name an origin by group or document");
    return EXIT_USAGE;
  }
  const state = await openAudit(args.dir);
  if (state.isErr()) return dirError(state.error, io);
  const { files, inventory, documents, decisions } = state.value;
  const classes = await deps.runInTx((tx) => deps.store.listProfileClasses(tx, inventory.userId));
  if (origin !== null && !liveOrigins(classes).has(origin)) {
    io.err(`error: there is no class for ${args.origin}: withhold, or make the class first`);
    return 1;
  }
  const chosen = args.undecided ? undecided(documents, decisions) : selected(args, documents, io);
  if (chosen === null) return 1;
  const decision = decide(chosen, origin, deps.now());
  if (chosen.length > 0) await files.appendDecision(decision);
  const left = undecided(documents, [...decisions, decision]);
  io.out(
    `${chosen.length} document(s): ${args.origin}. ${left.length} document(s) still need a decision.`,
  );
  return 0;
}

async function repair(
  args: { dir: string; apply: boolean; timeoutMinutes: number | undefined },
  deps: MemoryCliDeps,
  io: CliIo,
): Promise<number> {
  const state = await openAudit(args.dir);
  if (state.isErr()) return dirError(state.error, io);
  const { files, inventory, decisions } = state.value;
  const classes = registryOf(
    await deps.runInTx((tx) => deps.store.listProfileClasses(tx, inventory.userId)),
  );
  const input = { audited: inventory, classes, decisions };
  if (!args.apply) {
    const plan = await previewRepair(deps, input);
    if (plan.isErr()) return repairError(plan.error, io);
    const { targets, relabel } = plan.value;
    io.out("origin\tdocuments\tto relabel");
    const changing = new Set(relabel.map((r) => r.documentId));
    for (const [origin, some] of R.entries(R.groupBy([...targets], ([, o]) => o ?? "withheld"))) {
      const changed = some.filter(([id]) => changing.has(id)).length;
      io.out([origin, some.length, changed].join("\t"));
    }
    io.out(
      `Nothing was changed. --apply also rebuilds all ${inventory.observations.length} observations. Back up Hindsight and cogmo's database, then pass it.`,
    );
    return 0;
  }
  const progress = await files.repairProgress();
  if (progress.isErr()) return dirError(progress.error, io);
  const { takenAt } = inventory;
  let observationsCleared =
    progress.value?.takenAt === takenAt && progress.value.observationsCleared;
  const repaired = await repairBank(
    {
      bank: deps.bank,
      settleOwedWrites: async (documentIds) => {
        const { turns, staged } = await settleOwedWrites(deps, {
          userId: inventory.userId,
          documentIds,
          keepUnsent: async (facts) => {
            const file = await files.saveUnsent(facts);
            io.out(
              `Hindsight took some turns only in part: ${facts.length} fact(s) it doesn't have are in ${file}, and cogmo won't send them again.`,
            );
          },
        });
        if (turns + staged > 0) {
          io.out(
            `Marked ${turns} turn(s) and ${staged} staged row(s) as stored: the bank has them.`,
          );
        }
      },
      sleep: deps.sleep,
      now: deps.now,
      journal: {
        recordDecision: (decision) => files.appendDecision(decision),
        areObservationsCleared: async () => observationsCleared,
        setObservationsCleared: async (cleared) => {
          await files.saveRepairProgress({ takenAt, observationsCleared: cleared });
          observationsCleared = cleared;
        },
      },
      progress: (line) => io.out(line),
    },
    {
      ...input,
      settleMs: (args.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000,
      pollMs: POLL_MS,
    },
  );
  if (repaired.isErr()) return repairError(repaired.error, io);
  const { relabelled, withheldFactIds } = repaired.value;
  const file = await files.writeResult("withheld.json", {
    verifiedAt: deps.now().toISOString(),
    factIds: withheldFactIds,
  });
  io.out(
    `Repaired and verified: ${relabelled} document(s) relabelled in this run, ${withheldFactIds.length} fact(s) withheld (${file}).`,
  );
  io.out("Let Hindsight consolidate by itself again before you start `cogmo serve`.");
  return 0;
}

function dirError(error: AuditDirError, io: CliIo): number {
  io.err(
    match(error)
      .with({ kind: "no_audit" }, (e) => `error: no audit in ${e.dir}: run \`cogmo memory audit\``)
      .with(
        { kind: "not_private" },
        (e) => `error: others can read ${e.dir}, and the audit holds memory text: chmod 700 it`,
      )
      .with({ kind: "unreadable" }, (e) => `error: ${e.file} is not a file an audit wrote`)
      .with({ kind: "exists" }, (e) => `error: ${e.file} is there already`)
      .exhaustive(),
  );
  return 1;
}

function repairError(error: RepairError, io: CliIo): number {
  io.err(
    match(error)
      .returnType<string>()
      .with(
        { kind: "busy" },
        () =>
          "error: Hindsight still has work, or something writes to it. Stop `cogmo serve`, let it finish and run this again",
      )
      .with(
        { kind: "unavailable" },
        (e) =>
          `error: Hindsight failed to ${e.operation} (${e.status ?? "no answer"}). Check it and run this again; until a repair has verified the bank, \`cogmo serve\` stays stopped`,
      )
      .with(
        {
          kind: P.union(
            "changed_since_audit",
            "undecided",
            "decided_on_unknown_class",
            "facts_without_document",
          ),
        },
        (e) => planError(e),
      )
      .with(
        { kind: "consolidates_by_itself" },
        () =>
          "error: Hindsight consolidates by itself, which could bring back what a repair deletes. Restart it with HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION=false on each of its processes, and remove the bank's own enable_auto_consolidation if it has one. Nothing was changed",
      )
      .with(
        { kind: "not_settled" },
        (e) =>
          `error: Hindsight did not finish: ${e.openOperations} operation(s) open, ${e.waitingFacts} fact(s) waiting, ${e.failedFacts} failed. Check its log and run this again; \`cogmo serve\` stays stopped`,
      )
      .with(
        { kind: "not_verified" },
        (e) =>
          `error: the bank is not as decided; \`cogmo serve\` stays stopped:\n${R.entries(
            R.groupBy(e.issues, (i) => i.kind),
          )
            .map(([kind, issues]) => `  ${kind}: ${ids(issues.map((i) => i.id))}`)
            .join("\n")}`,
      )
      .exhaustive(),
  );
  return 1;
}

function planError(error: PlanError): string {
  return match(error)
    .with(
      { kind: "changed_since_audit" },
      (e) =>
        `error: the bank changed since the audit: ${ids(e.ids)}. Run \`cogmo memory audit\` again; decisions on unchanged documents stay`,
    )
    .with({ kind: "undecided" }, (e) => `error: no decision yet on ${ids(e.documentIds)}`)
    .with(
      { kind: "decided_on_unknown_class" },
      (e) => `error: decided for a class that is gone: ${ids(e.documentIds)}`,
    )
    .with(
      { kind: "facts_without_document" },
      (e) =>
        `error: these facts belong to no document, so they can't be relabelled: ${ids(e.factIds)}`,
    )
    .exhaustive();
}

function ids(all: ReadonlyArray<string>): string {
  const more = all.length - IDS_SHOWN;
  return `${all.length} (${all.slice(0, IDS_SHOWN).join(", ")}${more > 0 ? `, and ${more} more` : ""})`;
}
