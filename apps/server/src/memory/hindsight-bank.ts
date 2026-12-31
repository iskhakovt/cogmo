import { type Client, type ListMemoryUnitsResponse, sdk } from "@vectorize-io/hindsight-client";
import { err, ok, Result } from "neverthrow";
import * as R from "remeda";
import { z } from "zod";
import { isMissingBank } from "./hindsight.js";
import { createHindsightClients } from "./hindsight-clients.js";
import type {
  BankContents,
  BankDocument,
  BankError,
  BankFact,
  BankObservation,
  BankOperations,
  BankUnavailable,
  Consolidation,
  DocumentText,
  MemoryBank,
} from "./memory-bank.js";

const PAGE = 500;

type MemoryRow = ListMemoryUnitsResponse["items"][number];

/** The scoping a retain or the last PATCH asked for, kept in the document's retain params. */
const RetainParamsSchema = z.object({
  observation_scopes: z.union([z.string(), z.array(z.array(z.string()))]).nullish(),
});

interface SdkReply<T> {
  data?: T | undefined;
  error?: unknown;
  response?: Response | undefined;
}

/** `MemoryBank` over Hindsight's HTTP API. Each call is one request, or one per page. */
export class HindsightMemoryBank implements MemoryBank {
  #client: Client;

  constructor(baseUrl: string, apiKey: string) {
    this.#client = createHindsightClients(baseUrl, apiKey).sdkClient;
  }

  async read(bankId: string): Promise<Result<BankContents, BankError>> {
    const documents = await everyPage("list documents", bankId, (offset) =>
      sdk.listDocuments({
        client: this.#client,
        path: { bank_id: bankId },
        query: { limit: PAGE, offset },
      }),
    );
    const rows = await everyPage("list memories", bankId, (offset) =>
      sdk.listMemories({
        client: this.#client,
        path: { bank_id: bankId },
        query: { limit: PAGE, offset, state: "valid" },
      }),
    );
    if (documents.isErr()) return err(documents.error);
    if (rows.isErr()) return err(rows.error);
    const [observations, facts] = R.partition(rows.value, (r) => r.fact_type === "observation");
    return ok({
      documents: documents.value.map(
        (d): BankDocument => ({
          id: d.id,
          tags: d.tags ?? [],
          observationScopes:
            RetainParamsSchema.parse(d.retain_params ?? {}).observation_scopes ?? null,
          contentHash: d.content_hash ?? null,
          createdAt: d.created_at ?? null,
        }),
      ),
      facts: facts.map(toFact),
      observations: observations.map(
        (o): BankObservation => ({
          id: o.id,
          text: o.text ?? "",
          tags: o.tags ?? [],
          sourceIds: o.source_memory_ids ?? [],
        }),
      ),
    });
  }

  async readDocument(
    bankId: string,
    documentId: string,
  ): Promise<Result<DocumentText, BankUnavailable>> {
    return dataOf(
      "read document",
      await sdk.getDocument({
        client: this.#client,
        path: { bank_id: bankId, document_id: documentId },
      }),
    ).map((d) => ({ text: d.original_text, contentHash: d.content_hash }));
  }

  async readOperations(bankId: string): Promise<Result<BankOperations, BankUnavailable>> {
    const newest = await this.#listOperations(bankId, null);
    // One after the other, and what waits twice: an operation goes from waiting
    // to running, or back to be retried, between two counts.
    const waiting = await this.#listOperations(bankId, "pending");
    const running = await this.#listOperations(bankId, "processing");
    const waitingAgain = await this.#listOperations(bankId, "pending");
    // One that runs can end by starting another, which each count may just miss.
    const newestAfter = await this.#listOperations(bankId, null);
    return Result.combine([newest, waiting, running, waitingAgain, newestAfter]).map(
      ([before, waited, ran, waitedAgain, after]) => {
        const last = after?.operations[0]?.id ?? null;
        const counted = Math.max(waited?.total ?? 0, waitedAgain?.total ?? 0) + (ran?.total ?? 0);
        const isNew = last !== (before?.operations[0]?.id ?? null);
        return { open: Math.max(counted, isNew ? 1 : 0), last };
      },
    );
  }

  async #listOperations(
    bankId: string,
    status: "pending" | "processing" | null,
  ): Promise<Result<{ total: number; operations: Array<{ id: string }> }, BankUnavailable>> {
    const res = await sdk.listOperations({
      client: this.#client,
      path: { bank_id: bankId },
      query: { limit: 1, ...(status !== null && { status }) },
    });
    if (isMissingBank(res.response?.status, res.error, bankId)) {
      return ok({ total: 0, operations: [] });
    }
    return dataOf("list operations", res);
  }

  async relabelDocument(
    bankId: string,
    documentId: string,
    tags: ReadonlyArray<string>,
  ): Promise<Result<void, BankUnavailable>> {
    return dataOf(
      "update document",
      await sdk.updateDocument({
        client: this.#client,
        path: { bank_id: bankId, document_id: documentId },
        body: { tags: [...tags], observation_scopes: "combined" },
      }),
    ).map(() => undefined);
  }

  async clearObservations(bankId: string): Promise<Result<void, BankUnavailable>> {
    return dataOf(
      "clear observations",
      await sdk.clearObservations({ client: this.#client, path: { bank_id: bankId } }),
    ).map(() => undefined);
  }

  async consolidate(bankId: string): Promise<Result<void, BankUnavailable>> {
    const request = { client: this.#client, path: { bank_id: bankId } };
    const recovered = dataOf("recover consolidation", await sdk.recoverConsolidation(request));
    if (recovered.isErr()) return err(recovered.error);
    return dataOf("trigger consolidation", await sdk.triggerConsolidation(request)).map(
      () => undefined,
    );
  }
}

function toFact(row: MemoryRow): BankFact {
  return {
    id: row.id,
    documentId: row.document_id ?? null,
    kind: row.fact_type ?? "unknown",
    text: row.text ?? "",
    context: row.context ? row.context : null,
    tags: row.tags ?? [],
    metadata: row.metadata ?? {},
    // In no set order.
    entities: (row.entities ?? "").split(", ").sort().join(", ") || null,
    mentionedAt: row.mentioned_at ?? null,
    occurredStart: row.occurred_start ?? null,
    occurredEnd: row.occurred_end ?? null,
    consolidation: consolidationOf(row),
  };
}

function consolidationOf(row: MemoryRow): Consolidation {
  if (row.consolidation_failed_at != null) return "failed";
  return row.consolidated_at != null ? "done" : "pending";
}

function dataOf<T>(operation: string, res: SdkReply<T>): Result<T, BankUnavailable> {
  return res.data === undefined
    ? err({ kind: "unavailable", operation, status: res.response?.status ?? null })
    : ok(res.data);
}

/** Every row of a list; none for a bank that was never created. */
async function everyPage<T extends { id: string }>(
  operation: string,
  bankId: string,
  list: (offset: number) => Promise<SdkReply<{ items: T[]; total: number }>>,
): Promise<Result<ReadonlyArray<T>, BankError>> {
  const rows: T[] = [];
  for (;;) {
    const res = await list(rows.length);
    if (isMissingBank(res.response?.status, res.error, bankId)) return ok([]);
    const page = dataOf(operation, res);
    if (page.isErr()) return err(page.error);
    const { items, total } = page.value;
    rows.push(...items);
    if (items.length > 0 && rows.length < total) continue;
    // Pages go by offset, so a write between two of them can repeat or skip a row.
    if (rows.length !== total || R.uniqueBy(rows, (r) => r.id).length !== total) {
      return err({ kind: "changing" });
    }
    return ok(rows);
  }
}
