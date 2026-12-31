import { type Client, type ListMemoryUnitsResponse, sdk } from "@vectorize-io/hindsight-client";
import * as R from "remeda";
import { z } from "zod";
import { isMissingBank, requestError } from "./hindsight.js";
import { createHindsightClients } from "./hindsight-clients.js";
import type {
  BankContents,
  BankDocument,
  BankFact,
  BankObservation,
  Consolidation,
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

  async read(bankId: string): Promise<BankContents> {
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
    const [observations, facts] = R.partition(rows, (r) => r.fact_type === "observation");
    return {
      documents: documents.map(
        (d): BankDocument => ({
          id: d.id,
          tags: d.tags ?? [],
          observationScopes:
            RetainParamsSchema.parse(d.retain_params ?? {}).observation_scopes ?? null,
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
    };
  }

  async countOpenOperations(bankId: string): Promise<number> {
    const totals = await Promise.all(
      ["pending", "processing"].map(async (status) => {
        const res = await sdk.listOperations({
          client: this.#client,
          path: { bank_id: bankId },
          query: { status, limit: 1 },
        });
        if (isMissingBank(res.response?.status, res.error, bankId)) return 0;
        return dataOf("list operations", res).total;
      }),
    );
    return R.sum(totals);
  }

  async relabelDocument(
    bankId: string,
    documentId: string,
    tags: ReadonlyArray<string>,
  ): Promise<void> {
    dataOf(
      "update document",
      await sdk.updateDocument({
        client: this.#client,
        path: { bank_id: bankId, document_id: documentId },
        body: { tags: [...tags], observation_scopes: "combined" },
      }),
    );
  }

  async clearObservations(bankId: string, factId: string): Promise<void> {
    dataOf(
      "clear observations",
      await sdk.clearMemoryObservations({
        client: this.#client,
        path: { bank_id: bankId, memory_id: factId },
      }),
    );
  }

  async consolidate(bankId: string): Promise<void> {
    const request = { client: this.#client, path: { bank_id: bankId } };
    dataOf("recover consolidation", await sdk.recoverConsolidation(request));
    dataOf("trigger consolidation", await sdk.triggerConsolidation(request));
  }
}

function toFact(row: MemoryRow): BankFact {
  const source = row.metadata?.source;
  return {
    id: row.id,
    documentId: row.document_id ?? null,
    kind: row.fact_type ?? "unknown",
    text: row.text ?? "",
    tags: row.tags ?? [],
    source: typeof source === "string" ? source : null,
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

function dataOf<T>(operation: string, res: SdkReply<T>): T {
  if (res.data === undefined) throw requestError(operation, res.response?.status, res.error);
  return res.data;
}

/** Every row of a list; none for a bank that was never created. */
async function everyPage<T extends { id: string }>(
  operation: string,
  bankId: string,
  list: (offset: number) => Promise<SdkReply<{ items: T[]; total: number }>>,
): Promise<ReadonlyArray<T>> {
  const rows: T[] = [];
  for (;;) {
    const res = await list(rows.length);
    if (isMissingBank(res.response?.status, res.error, bankId)) return [];
    const { items, total } = dataOf(operation, res);
    rows.push(...items);
    if (items.length > 0 && rows.length < total) continue;
    // Pages go by offset, so a write between two of them can repeat or skip a row.
    if (rows.length !== total || R.uniqueBy(rows, (r) => r.id).length !== total) {
      throw new Error(`${operation}: the bank changed while it was read`);
    }
    return rows;
  }
}
