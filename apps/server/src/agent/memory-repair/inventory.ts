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
        source: z.string().nullable(),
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

/** The bank's contents while nothing changes them. */
export async function readQuietBank(
  bank: Pick<MemoryBank, "read" | "countOpenOperations">,
  bankId: string,
): Promise<Result<BankContents, NotQuiet>> {
  const contents = (await bank.read(bankId)).mapErr(notQuiet);
  if (contents.isErr()) return err(contents.error);
  return (await confirmQuiet(bank, bankId, contents.value)).map(() => contents.value);
}

/**
 * Whether `contents`, just read, are the bank's and nothing is about to change
 * them: no operation is open, and a second read finds the same rows. A write
 * that ended after the first read left no operation open, and shows only there.
 */
export async function confirmQuiet(
  bank: Pick<MemoryBank, "read" | "countOpenOperations">,
  bankId: string,
  contents: BankContents,
): Promise<Result<void, NotQuiet>> {
  const quiet = await checkQuiet(bank, bankId);
  if (quiet.isErr()) return err(quiet.error);
  const again = (await bank.read(bankId)).mapErr(notQuiet);
  if (again.isErr()) return err(again.error);
  return R.isDeepEqual(byId(contents), byId(again.value)) ? ok(undefined) : err({ kind: "busy" });
}

function byId(bank: BankContents): BankContents {
  return {
    documents: R.sortBy(bank.documents, (d) => d.id),
    facts: R.sortBy(bank.facts, (f) => f.id),
    observations: R.sortBy(bank.observations, (o) => o.id),
  };
}

/** Whether no operation waits or runs. */
async function checkQuiet(
  bank: Pick<MemoryBank, "countOpenOperations">,
  bankId: string,
): Promise<Result<void, NotQuiet>> {
  const open = await bank.countOpenOperations(bankId);
  if (open.isErr()) return err(open.error);
  return open.value > 0 ? err({ kind: "busy" }) : ok(undefined);
}
