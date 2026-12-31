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

/** How many facts are read singly at once. */
const FACTS_AT_ONCE = 8;

/** How many operations are named, the most Hindsight lists at once. */
const NEWEST = 100;

/** The statuses an operation keeps once it has one, short of an operator's retry. */
const ENDED = ["completed", "failed", "cancelled"] as const;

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

interface OperationPage {
  total: number;
  ids: ReadonlyArray<string>;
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
    const [observations, factRows] = R.partition(rows.value, (r) => r.fact_type === "observation");
    const facts: BankFact[] = [];
    for (const some of R.chunk(factRows, FACTS_AT_ONCE)) {
      const read = Result.combine(
        await Promise.all(
          some.map(async (row) =>
            (await this.#readEntities(bankId, row)).map((entities) => toFact(row, entities)),
          ),
        ),
      );
      if (read.isErr()) return err(read.error);
      facts.push(...read.value);
    }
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
      facts,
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
    // The newest before the total: Hindsight counts before it lists, so one
    // answer's total can lack the newest it names.
    const before = await this.#listOperations(bankId, null);
    const all = await this.#listOperations(bankId, null);
    // What has ended stays ended, while an open one goes back and forth between
    // waiting and running. So count those: whatever else there was is open.
    const ended: Array<Result<OperationPage, BankUnavailable>> = [];
    for (const status of ENDED) ended.push(await this.#listOperations(bankId, status));
    const after = await this.#listOperations(bankId, null);
    return Result.combine([before, all, after, Result.combine(ended)]).map(
      ([first, counted, last, endedPages]) => {
        const open = counted.total - R.sumBy(endedPages, (page) => page.total);
        // Hindsight orders them by when their transactions began, so one that
        // was slow to commit shows in the total and not as the newest.
        const isNew = !R.isDeepEqual(last.ids, first.ids) || last.total !== counted.total;
        return { open: Math.max(open, isNew ? 1 : 0), total: last.total, newest: last.ids };
      },
    );
  }

  async #listOperations(
    bankId: string,
    status: (typeof ENDED)[number] | null,
  ): Promise<Result<OperationPage, BankUnavailable>> {
    const res = await sdk.listOperations({
      client: this.#client,
      path: { bank_id: bankId },
      query: { limit: status === null ? NEWEST : 1, ...(status !== null && { status }) },
    });
    if (isMissingBank(res.response?.status, res.error, bankId)) {
      return ok({ total: 0, ids: [] });
    }
    return dataOf("list operations", res).map(({ total, operations }) => ({
      total,
      ids: operations.map((o) => o.id),
    }));
  }

  /**
   * The names linked to a fact, sorted. The list joins them with commas, which
   * a name may hold itself, so several are read from the fact.
   */
  async #readEntities(
    bankId: string,
    row: MemoryRow,
  ): Promise<Result<ReadonlyArray<string>, BankError>> {
    const joined = row.entities ?? "";
    if (!joined.includes(",")) return ok(joined === "" ? [] : [joined]);
    const res = await sdk.getMemory({
      client: this.#client,
      path: { bank_id: bankId, memory_id: row.id },
    });
    if (res.response?.status === 404) return err({ kind: "changing" });
    return dataOf("read memory", res).map((memory) => (memory.entities ?? []).toSorted());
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

function toFact(row: MemoryRow, entities: ReadonlyArray<string>): BankFact {
  return {
    id: row.id,
    documentId: row.document_id ?? null,
    kind: row.fact_type ?? "unknown",
    text: row.text ?? "",
    context: row.context ? row.context : null,
    tags: row.tags ?? [],
    metadata: row.metadata ?? {},
    entities,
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
