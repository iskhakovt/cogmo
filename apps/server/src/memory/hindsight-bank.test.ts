import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as R from "remeda";
import { afterEach, describe, expect, it } from "vitest";
import { HindsightMemoryBank } from "./hindsight-bank.js";

let server: Server | undefined;

afterEach(() => {
  server?.close();
});

/** A Hindsight that answers each request by `reply`: a status and a JSON body. */
async function serve(reply: (url: URL) => { status?: number; body: unknown }) {
  const started = createServer((req, res) => {
    const { status, body } = reply(new URL(req.url ?? "/", "http://hindsight"));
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
    }));
    const bank = await serve(
      lists({
        documents: [
          { id: "d", tags: ["t"], retain_params: { observation_scopes: "per_tag", context: "x" } },
          { id: "e" },
        ],
        memories: [
          ...facts,
          { id: "o", fact_type: "observation", tags: ["t"], source_memory_ids: ["fact-0"] },
        ],
      }),
    );

    const contents = await bank.read("bank");

    expect(contents.documents).toEqual([
      { id: "d", tags: ["t"], observationScopes: "per_tag", createdAt: null },
      { id: "e", tags: [], observationScopes: null, createdAt: null },
    ]);
    expect(contents.facts.map((f) => f.id)).toEqual(facts.map((f) => f.id));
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
    expect((await bank.read("bank")).facts[0]?.consolidation).toBe(state);
  });

  it("refuses pages that a write moved", async () => {
    const row = { id: "f", fact_type: "world" };
    const bank = await serve(lists({ documents: [], memories: [row, row] }));
    await expect(bank.read("bank")).rejects.toThrow("the bank changed while it was read");
  });

  it("reads a bank that was never created as empty, and passes any other failure on", async () => {
    let detail = "Bank 'bank' not found";
    const bank = await serve(() => ({ status: 404, body: { detail } }));
    expect(await bank.read("bank")).toEqual({ documents: [], facts: [], observations: [] });
    expect(await bank.countOpenOperations("bank")).toBe(0);
    detail = "Not Found";
    await expect(bank.read("bank")).rejects.toThrow("list documents 404");
  });
});

describe("HindsightMemoryBank.countOpenOperations", () => {
  it("counts what waits and what runs", async () => {
    const totals: Record<string, number> = { pending: 2, processing: 1, failed: 7 };
    const bank = await serve((url) => ({
      body: { operations: [], total: totals[url.searchParams.get("status") ?? ""] ?? 99 },
    }));
    expect(await bank.countOpenOperations("bank")).toBe(3);
  });
});
