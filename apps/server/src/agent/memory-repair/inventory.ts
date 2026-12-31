/**
 * What an audit saved: every row of a user's bank with its labels, the class
 * registry, and which profiles spoke in the turns the Observer read.
 */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import { z } from "zod";
import type {
  BankContents,
  BankError,
  BankOperations,
  BankUnavailable,
  MemoryBank,
} from "../../memory/memory-bank.js";

const TagsSchema = z.array(z.string()).readonly();

export const InventorySchema = z.object({
  version: z.literal(1),
  userId: z.string(),
  takenAt: z.iso.datetime(),
  classes: z
    .array(z.object({ name: z.string(), restricted: z.boolean(), createdAt: z.iso.datetime() }))
    .readonly(),
  /** The profiles that spoke in an Observer document's turn, by document id. */
  speakers: z.record(z.string(), z.array(z.string()).readonly()),
  documents: z
    .array(
      z.object({
        id: z.string(),
        tags: TagsSchema,
        observationScopes: z.union([z.string(), z.array(TagsSchema).readonly()]).nullable(),
        contentHash: z.string().nullable(),
        createdAt: z.string().nullable(),
      }),
    )
    .readonly(),
  facts: z
    .array(
      z.object({
        id: z.string(),
        documentId: z.string().nullable(),
        kind: z.string(),
        text: z.string(),
        context: z.string().nullable(),
        tags: TagsSchema,
        metadata: z.record(z.string(), z.unknown()).readonly(),
        entities: z.array(z.string()).readonly(),
        mentionedAt: z.string().nullable(),
        occurredStart: z.string().nullable(),
        occurredEnd: z.string().nullable(),
        consolidation: z.enum(["pending", "done", "failed"]),
      }),
    )
    .readonly(),
  observations: z
    .array(
      z.object({
        id: z.string(),
        text: z.string(),
        tags: TagsSchema,
        sourceIds: z.array(z.string()).readonly(),
      }),
    )
    .readonly(),
});
export type Inventory = z.infer<typeof InventorySchema>;

/** Why a bank can't be taken as it is: it is still changing, or Hindsight doesn't answer. */
export type NotQuiet = { kind: "busy" } | BankUnavailable;

/** A write between two pages of a read is something else at work on the bank. */
export function notQuiet(error: BankError): NotQuiet {
  return match(error)
    .returnType<NotQuiet>()
    .with({ kind: "changing" }, () => ({ kind: "busy" }))
    .with({ kind: "unavailable" }, (e) => e)
    .exhaustive();
}

/**
 * The bank's contents while nothing changes them: two reads find the same rows,
 * with no operation open before or after them and none accepted in between. A
 * write that began and ended meanwhile leaves none open.
 */
export async function readQuietBank(
  bank: Pick<MemoryBank, "read" | "readOperations">,
  bankId: string,
): Promise<Result<BankContents, NotQuiet>> {
  const before = await quietSince(bank, bankId);
  if (before.isErr()) return err(before.error);
  const first = (await bank.read(bankId)).mapErr(notQuiet);
  if (first.isErr()) return err(first.error);
  const second = (await bank.read(bankId)).mapErr(notQuiet);
  if (second.isErr()) return err(second.error);
  const after = await quietSince(bank, bankId);
  if (after.isErr()) return err(after.error);
  const isStill =
    R.isDeepEqual(after.value, before.value) &&
    R.isDeepEqual(byId(first.value), byId(second.value));
  return isStill ? ok(second.value) : err({ kind: "busy" });
}

/** The operations of a bank with none open. */
async function quietSince(
  bank: Pick<MemoryBank, "readOperations">,
  bankId: string,
): Promise<Result<BankOperations, NotQuiet>> {
  const operations = await bank.readOperations(bankId);
  if (operations.isErr()) return err(operations.error);
  return operations.value.open > 0 ? err({ kind: "busy" }) : ok(operations.value);
}

function byId(bank: BankContents): BankContents {
  return {
    documents: R.sortBy(bank.documents, (d) => d.id),
    facts: R.sortBy(bank.facts, (f) => f.id),
    observations: R.sortBy(bank.observations, (o) => o.id),
  };
}
