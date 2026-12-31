import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as R from "remeda";
import { afterEach, describe, expect, it } from "vitest";
import { expectOk } from "../test/assertions.js";
import { HindsightMemoryBank } from "./hindsight-bank.js";

let server: Server | undefined;

afterEach(() => {
  server?.close();
});

/** A Hindsight that answers each request by `reply`: a status and a JSON body. */
async function serve(reply: (url: URL, method: string) => { status?: number; body: unknown }) {
  const started = createServer((req, res) => {
    const { status, body } = reply(new URL(req.url ?? "/", "http://hindsight"), req.method ?? "");
    res.writeHead(status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server = started;
  await new Promise<void>((resolve) => started.listen(0, "127.0.0.1", resolve));
  return new HindsightMemoryBank(
    `http://127.0.0.1:${(started.address() as AddressInfo).port}`,
    "key",
  );
}

/**
 * Answers both lists from `documents` and `memories` rows, a page at a time,
 * and a single memory with the names `namesOf` its id.
 */
function lists(rows: {
  documents: ReadonlyArray<object>;
  memories: ReadonlyArray<object>;
  namesOf?: Readonly<Record<string, ReadonlyArray<string>>>;
}) {
  return (url: URL) => {
    const [, id] = /\/memories\/([^/]+)$/.exec(url.pathname) ?? [];
    if (id !== undefined && id !== "list") {
      const entities = rows.namesOf?.[id];
      return entities === undefined
        ? { status: 404, body: { detail: "Memory not found" } }
        : { body: { id, entities } };
    }
    const all = url.pathname.endsWith("/documents") ? rows.documents : rows.memories;
    const offset = Number(url.searchParams.get("offset"));
    const limit = Number(url.searchParams.get("limit"));
    return {
      body: { items: all.slice(offset, offset + limit), total: all.length, limit, offset },
    };
  };
}

describe("HindsightMemoryBank.read", () => {
  it("reads every page, and tells facts from observations", async () => {
    const facts = R.times(1_201, (i) => ({
      id: `fact-${i}`,
      fact_type: "world",
      document_id: "d",
      metadata: { source: "skill", skill: "notes" },
      entities: "Porto",
    }));
    const bank = await serve(
      lists({
        documents: [
          {
            id: "d",
            tags: ["t"],
            content_hash: "h",
            retain_params: { observation_scopes: "per_tag", context: "x" },
          },
          { id: "e" },
        ],
        memories: [
          ...facts,
          { id: "o", fact_type: "observation", tags: ["t"], source_memory_ids: ["fact-0"] },
        ],
      }),
    );

    const contents = expectOk(await bank.read("bank"));

    expect(contents.documents).toEqual([
      { id: "d", tags: ["t"], observationScopes: "per_tag", contentHash: "h", createdAt: null },
      { id: "e", tags: [], observationScopes: null, contentHash: null, createdAt: null },
    ]);
    expect(contents.facts.map((f) => f.id)).toEqual(facts.map((f) => f.id));
    expect(contents.facts[0]).toMatchObject({
      metadata: { source: "skill", skill: "notes" },
      entities: ["Porto"],
    });
    expect(contents.observations).toEqual([
      { id: "o", text: "", tags: ["t"], sourceIds: ["fact-0"] },
    ]);
  });

  it.each([
    { state: "done", row: { consolidated_at: "2026-01-01T00:00:00Z" } },
    { state: "pending", row: {} },
    { state: "failed", row: { consolidation_failed_at: "2026-01-01T00:00:00Z" } },
  ])("reads a fact's consolidation as $state", async ({ state, row }) => {
    const bank = await serve(
      lists({ documents: [], memories: [{ id: "f", fact_type: "world", ...row }] }),
    );
    expect(expectOk(await bank.read("bank")).facts[0]).toMatchObject({
      consolidation: state,
      entities: [],
    });
  });

  it("reads each of several names whole, a name that holds a comma included", async () => {
    const named = (names: ReadonlyArray<string>) => ({
      documents: [],
      memories: [{ id: "f", fact_type: "world", entities: names.join(", ") }],
      namesOf: { f: names },
    });
    const entitiesOf = async (names: ReadonlyArray<string>) => {
      const bank = await serve(lists(named(names)));
      const { facts } = expectOk(await bank.read("bank"));
      server?.close();
      return facts.map((f) => f.entities);
    };
    expect(await entitiesOf(["Smith, Bob", "Jones, Alice"])).toEqual([
      ["Jones, Alice", "Smith, Bob"],
    ]);
    expect(await entitiesOf(["Smith, Alice", "Jones, Bob"])).toEqual([
      ["Jones, Bob", "Smith, Alice"],
    ]);
  });

  it("refuses a bank whose fact went away before its names were read", async () => {
    const row = { id: "f", fact_type: "world", entities: "Porto, Lisbon" };
    const bank = await serve(lists({ documents: [], memories: [row] }));
    expect((await bank.read("bank"))._unsafeUnwrapErr()).toEqual({ kind: "changing" });
  });

  it("refuses pages that a write moved", async () => {
    const row = { id: "f", fact_type: "world" };
    const bank = await serve(lists({ documents: [], memories: [row, row] }));
    expect((await bank.read("bank"))._unsafeUnwrapErr()).toEqual({ kind: "changing" });
  });

  it("reads a bank that was never created as empty, and passes any other failure on", async () => {
    let detail = "Bank 'bank' not found";
    const bank = await serve(() => ({ status: 404, body: { detail } }));
    expect(expectOk(await bank.read("bank"))).toEqual({
      documents: [],
      facts: [],
      observations: [],
    });
    expect(expectOk(await bank.countOpenOperations("bank"))).toBe(0);
    expect(expectOk(await bank.consolidatesByItself("bank"))).toBe(false);
    detail = "Not Found";
    expect((await bank.read("bank"))._unsafeUnwrapErr()).toEqual({
      kind: "unavailable",
      operation: "list documents",
      status: 404,
    });
  });
});

describe("HindsightMemoryBank.readDocument", () => {
  it("reads a document's text with the hash that says which text it is", async () => {
    const bank = await serve((url) => ({
      body: { id: url.pathname, original_text: "said", content_hash: "h" },
    }));
    expect(expectOk(await bank.readDocument("bank", "d"))).toEqual({
      text: "said",
      contentHash: "h",
    });
  });
});

describe("HindsightMemoryBank.countOpenOperations", () => {
  it("counts whatever has not ended, from a count made for it", async () => {
    const asked: string[] = [];
    const bank = await serve((url) => {
      asked.push(url.pathname + url.search);
      return {
        body: {
          operations_by_status: {
            completed: 9,
            failed: 8,
            cancelled: 7,
            pending: 1,
            processing: 2,
            paused: 4,
          },
        },
      };
    });
    expect(expectOk(await bank.countOpenOperations("bank"))).toBe(7);
    expect(asked).toEqual(["/v1/default/banks/bank/stats?refresh=true"]);
  });

  it("doesn't take an answer without the counts for none", async () => {
    const bank = await serve(() => ({ body: {} }));
    expect((await bank.countOpenOperations("bank"))._unsafeUnwrapErr()).toMatchObject({
      kind: "unavailable",
    });
  });
});

describe("HindsightMemoryBank.consolidatesByItself", () => {
  it.each([
    { config: { enable_auto_consolidation: false }, automatic: false },
    { config: { enable_auto_consolidation: true }, automatic: true },
    { config: {}, automatic: true },
  ])("reads $config as $automatic", async ({ config, automatic }) => {
    const bank = await serve(() => ({ body: { bank_id: "bank", config, overrides: {} } }));
    expect(expectOk(await bank.consolidatesByItself("bank"))).toBe(automatic);
  });

  it("passes a failure on", async () => {
    const bank = await serve(() => ({ status: 503, body: {} }));
    expect((await bank.consolidatesByItself("bank"))._unsafeUnwrapErr()).toEqual({
      kind: "unavailable",
      operation: "read the bank's config",
      status: 503,
    });
  });
});

describe("HindsightMemoryBank's changes", () => {
  it.each([
    {
      change: "clears every observation",
      make: (bank: HindsightMemoryBank) => bank.clearObservations("bank"),
      requests: ["DELETE /v1/default/banks/bank/observations"],
    },
    {
      change: "recovers failed facts, then consolidates",
      make: (bank: HindsightMemoryBank) => bank.consolidate("bank"),
      requests: [
        "POST /v1/default/banks/bank/consolidation/recover",
        "POST /v1/default/banks/bank/consolidate",
      ],
    },
  ])("$change, and passes a refusal on", async ({ make, requests }) => {
    const seen: string[] = [];
    let status = 200;
    const bank = await serve((url, method) => {
      seen.push(`${method} ${url.pathname}`);
      return { status, body: {} };
    });

    expectOk(await make(bank));
    expect(seen).toEqual(requests);

    status = 503;
    expect((await make(bank))._unsafeUnwrapErr()).toMatchObject({
      kind: "unavailable",
      status: 503,
    });
  });
});
