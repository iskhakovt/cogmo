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
    expect(expectOk(await bank.readOperations("bank"))).toEqual({
      open: 0,
      total: 0,
      newest: [],
    });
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

describe("HindsightMemoryBank.readOperations", () => {
  /** A bank whose operations have `statuses`, newest first. */
  const serveOperations = (
    statuses: () => ReadonlyArray<{ id: string; status: string }>,
  ): Promise<HindsightMemoryBank> =>
    serve((url) => {
      const asked = url.searchParams.get("status");
      const matching = statuses().filter((o) => asked === null || o.status === asked);
      return {
        body: {
          operations: matching.slice(0, Number(url.searchParams.get("limit"))),
          total: matching.length,
        },
      };
    });

  it("counts whatever has not ended, and names the one accepted last", async () => {
    const bank = await serveOperations(() =>
      ["completed", "pending", "failed", "processing", "cancelled", "paused"].map((status, i) => ({
        id: `operation-${i}`,
        status,
      })),
    );
    expect(expectOk(await bank.readOperations("bank"))).toEqual({
      open: 3,
      total: 6,
      newest: R.times(6, (i) => `operation-${i}`),
    });
  });

  it.each([
    { from: "pending", to: "processing" },
    { from: "processing", to: "pending" },
  ])("counts one that goes from $from to $to and back with every request", async ({ from, to }) => {
    let requests = 0;
    const bank = await serveOperations(() => {
      requests += 1;
      return [
        { id: "ended", status: "completed" },
        { id: "retried", status: requests % 2 === 1 ? from : to },
      ];
    });
    expect(expectOk(await bank.readOperations("bank")).open).toBe(1);
  });

  it("counts one that another started as it ended", async () => {
    let requests = 0;
    const bank = await serveOperations(() => {
      requests += 1;
      return requests <= 2
        ? [{ id: "first", status: "processing" }]
        : [
            { id: "second", status: "pending" },
            { id: "first", status: "completed" },
          ];
    });
    expect(expectOk(await bank.readOperations("bank"))).toEqual({
      open: 1,
      total: 2,
      newest: ["second", "first"],
    });
  });

  it("counts one accepted between an answer's total and its list", async () => {
    // The second is accepted as the first answer is made, and the first has ended by the next.
    let requests = 0;
    const bank = await serve((url) => {
      requests += 1;
      const second = { id: "second", status: "processing" };
      const first = { id: "first", status: requests === 1 ? "processing" : "completed" };
      if (requests === 1) return { body: { operations: [second], total: 1 } };
      const asked = url.searchParams.get("status");
      const matching = [second, first].filter((o) => asked === null || o.status === asked);
      return {
        body: {
          operations: matching.slice(0, Number(url.searchParams.get("limit"))),
          total: matching.length,
        },
      };
    });
    expect(expectOk(await bank.readOperations("bank")).open).toBe(1);
  });

  it("counts one that was slow to commit, which sorts behind the newest", async () => {
    let requests = 0;
    const bank = await serveOperations(() => {
      requests += 1;
      return requests <= 2
        ? [{ id: "newest", status: "processing" }]
        : [
            { id: "newest", status: "cancelled" },
            { id: "slow", status: "pending" },
          ];
    });
    expect(expectOk(await bank.readOperations("bank"))).toEqual({
      open: 1,
      total: 2,
      newest: ["newest", "slow"],
    });
  });

  it("counts one that was slow to commit as an old one was pruned", async () => {
    let requests = 0;
    const bank = await serveOperations(() => {
      requests += 1;
      const newest = { id: "newest", status: "completed" };
      const slow = { id: "slow", status: "pending" };
      const old = { id: "old", status: "completed" };
      if (requests <= 2) return [newest, old];
      return requests <= 5 ? [newest, slow, old] : [newest, slow];
    });
    expect(expectOk(await bank.readOperations("bank")).open).toBe(1);
  });

  it("counts one that was slow to commit behind the newest hundred", async () => {
    const newer = R.times(100, (i) => ({ id: `operation-${i}`, status: "completed" }));
    let requests = 0;
    const bank = await serveOperations(() => {
      requests += 1;
      return requests <= 5 ? newer : [...newer, { id: "slow", status: "pending" }];
    });
    expect(expectOk(await bank.readOperations("bank")).open).toBe(1);
  });

  it("takes a record deleted while it counts for an open operation", async () => {
    let requests = 0;
    const bank = await serveOperations(() => {
      requests += 1;
      return [
        { id: "kept", status: "completed" },
        ...(requests <= 2 ? [{ id: "pruned", status: "completed" }] : []),
      ];
    });
    expect(expectOk(await bank.readOperations("bank")).open).toBe(1);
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
