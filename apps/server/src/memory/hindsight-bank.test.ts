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

/** Answers both lists from `documents` and `memories` rows, a page at a time. */
function lists(rows: { documents: ReadonlyArray<object>; memories: ReadonlyArray<object> }) {
  return (url: URL) => {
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
      entities: "Porto, Lisbon",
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
      entities: "Lisbon, Porto",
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
      entities: null,
    });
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
    expect(expectOk(await bank.readOperations("bank"))).toEqual({ open: 0, last: null });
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
  it("counts what waits and what runs, and names the one accepted last", async () => {
    const totals: Record<string, number> = { pending: 2, processing: 1, failed: 7 };
    const bank = await serve((url) => ({
      body: {
        operations: [{ id: `newest of ${url.searchParams.get("status") ?? "all"}` }],
        total: totals[url.searchParams.get("status") ?? ""] ?? 99,
      },
    }));
    expect(expectOk(await bank.readOperations("bank"))).toEqual({ open: 3, last: "newest of all" });
  });

  it.each([
    { move: "starts", states: ["pending", "processing"] },
    { move: "goes back to be retried", states: ["processing", "pending"] },
  ])("counts one that $move while it counts", async ({ states }) => {
    // It moves after each request that didn't find it.
    let [state, next] = states;
    const bank = await serve((url) => {
      const asked = url.searchParams.get("status");
      const isFound = asked === state;
      if (asked !== null && !isFound) state = next;
      return { body: { operations: [], total: isFound ? 1 : 0 } };
    });
    expect(expectOk(await bank.readOperations("bank")).open).toBeGreaterThan(0);
  });

  it("counts one that another started as it ended, between two counts", async () => {
    // The first runs while the waiting are counted, and the second while they are counted again.
    let requests = 0;
    const bank = await serve((url) => {
      requests += 1;
      const isWaitingCount = url.searchParams.get("status") === "pending";
      const newest = isWaitingCount || requests === 1 ? "first" : "second";
      return { body: { operations: [{ id: newest }], total: 0 } };
    });
    expect(expectOk(await bank.readOperations("bank"))).toEqual({ open: 1, last: "second" });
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
