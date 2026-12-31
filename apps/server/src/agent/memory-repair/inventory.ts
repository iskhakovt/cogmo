/**
 * What an audit saved: every row of a user's bank with its labels, the class
 * registry, and which profiles spoke in the turns the Observer read.
 */

import { err, ok, type Result } from "neverthrow";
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

/** The bank's contents, with no operation waiting or running that could still change them. */
export async function readQuietBank(
  bank: Pick<MemoryBank, "read" | "countOpenOperations">,
  bankId: string,
): Promise<Result<BankContents, NotQuiet>> {
  const before = await checkQuiet(bank, bankId);
  if (before.isErr()) return err(before.error);
  const contents = (await bank.read(bankId)).mapErr(notQuiet);
  if (contents.isErr()) return err(contents.error);
  return (await checkQuiet(bank, bankId)).map(() => contents.value);
}

/** Whether no operation waits or runs. */
export async function checkQuiet(
  bank: Pick<MemoryBank, "countOpenOperations">,
  bankId: string,
): Promise<Result<void, NotQuiet>> {
  const open = await bank.countOpenOperations(bankId);
  if (open.isErr()) return err(open.error);
  return open.value > 0 ? err({ kind: "busy" }) : ok(undefined);
}
