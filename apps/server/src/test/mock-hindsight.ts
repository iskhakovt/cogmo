/**
 * A Hindsight of a test's own, running its mock model on deterministic
 * embeddings: real storage, consolidation and tag filters, no model calls and
 * no cassette. Start one per file; its banks are the file's alone.
 */

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import { type ListMemoryUnitsResponse, sdk } from "@vectorize-io/hindsight-client";
import { z } from "zod";
import {
  exposeHostPort,
  HINDSIGHT_TEST_API_KEY,
  hindsightMockModel,
} from "../../dev/containers.js";
import { createHindsightClients, describeHindsightError } from "../memory/hindsight-clients.js";

/** The dimensions Hindsight expects of `text-embedding-3-small`. */
const DIMENSIONS = 1536;

const EmbeddingsRequestSchema = z.object({
  model: z.string(),
  input: z.union([z.string(), z.array(z.string())]),
});

/** A hashed bag of words, normalised: texts that share words are near each other. */
function embed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const slot = createHash("sha256").update(word).digest().readUInt32BE(0) % DIMENSIONS;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((v) => v / norm);
}

async function startEmbeddings(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const reply = async () => {
      const { model, input } = EmbeddingsRequestSchema.parse(await json(req));
      const data = [input].flat().map((text, index) => ({
        object: "embedding",
        index,
        embedding: embed(text),
      }));
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          object: "list",
          model,
          data,
          usage: { prompt_tokens: 0, total_tokens: 0 },
        }),
      );
    };
    reply().catch((error: unknown) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export type StoredRow = ListMemoryUnitsResponse["items"][number];

export interface MockHindsight {
  url: string;
  apiKey: string;
  /**
   * Every row of a bank, once it holds `documents` documents, each fact is
   * consolidated and the rows have stopped changing. The mock model also makes
   * facts of the extraction prompt's own lines, so a document holds several.
   */
  settledRows(bankId: string, documents: number): Promise<ReadonlyArray<StoredRow>>;
  stop(): Promise<void>;
}

const PAGE = 500;

export async function startMockHindsight(): Promise<MockHindsight> {
  const embeddings = await startEmbeddings();
  const embeddingsBaseUrl = `${await exposeHostPort(embeddings.port)}/v1`;
  const container = await hindsightMockModel({ embeddingsBaseUrl }).start();
  const url = `http://${container.getHost()}:${container.getMappedPort(8888)}`;
  const { sdkClient } = createHindsightClients(url, HINDSIGHT_TEST_API_KEY);

  async function rows(bankId: string, offset = 0): Promise<ReadonlyArray<StoredRow>> {
    const { data, error, response } = await sdk.listMemories({
      client: sdkClient,
      path: { bank_id: bankId },
      query: { limit: PAGE, offset },
    });
    // The first retain creates the bank, some time after it is accepted.
    if (response?.status === 404) return [];
    if (data === undefined) throw new Error(`list memories: ${describeHindsightError(error)}`);
    if (data.items.length < PAGE) return data.items;
    return [...data.items, ...(await rows(bankId, offset + PAGE))];
  }

  return {
    url,
    apiKey: HINDSIGHT_TEST_API_KEY,
    async settledRows(bankId, documents) {
      const deadline = Date.now() + 80_000;
      let last = "";
      while (Date.now() < deadline) {
        const found = await rows(bankId);
        const stored = found.filter((r) => r.fact_type !== "observation");
        const state = JSON.stringify(found);
        const done =
          new Set(stored.map((r) => r.document_id)).size === documents &&
          stored.every((r) => r.consolidated_at != null);
        if (done && state === last) return found;
        last = state;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      throw new Error(`bank ${bankId} did not settle on ${documents} documents`);
    },
    async stop() {
      // The container first: it reaches the embeddings through a forwarder in
      // this process, which a late call would crash.
      await container.stop();
      await embeddings.close();
    },
  };
}
