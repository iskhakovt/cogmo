/**
 * What an audit saved: every row of a user's bank with its labels, the class
 * registry, and which profiles spoke in the turns the Observer read.
 */

import { z } from "zod";
import type { BankContents, MemoryBank } from "../../memory/memory-bank.js";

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

/** The bank's contents, or null while an operation waits or runs, when it can still change. */
export async function readQuietBank(
  bank: Pick<MemoryBank, "read" | "countOpenOperations">,
  bankId: string,
): Promise<BankContents | null> {
  if ((await bank.countOpenOperations(bankId)) > 0) return null;
  const contents = await bank.read(bankId);
  return (await bank.countOpenOperations(bankId)) > 0 ? null : contents;
}
