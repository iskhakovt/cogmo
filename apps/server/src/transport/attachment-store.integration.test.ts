/// <reference path="../../test/vitest.d.ts" />

/**
 * The attachment store's listing and delete against the test stack's object
 * store: what a listing returns past one page, for a prefix, and for keys
 * XML or a URL would mangle.
 */

import { randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectDefined, expectOk } from "../test/assertions.js";
import { type AttachmentStore, createAttachmentStore } from "./attachment-store.js";

let s3: S3Client;
let store: AttachmentStore;

beforeAll(() => {
  s3 = new S3Client({
    ...(process.env.S3_ENDPOINT && { endpoint: process.env.S3_ENDPOINT }),
    region: process.env.S3_REGION ?? "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: expectDefined(process.env.S3_ACCESS_KEY, "S3_ACCESS_KEY"),
      secretAccessKey: expectDefined(process.env.S3_SECRET_KEY, "S3_SECRET_KEY"),
    },
  });
  store = createAttachmentStore(s3, process.env.S3_BUCKET ?? "cogmo-files");
});

afterAll(() => {
  s3?.destroy();
});

describe("AttachmentStore.list on the object store", () => {
  it("returns every object of a prefix longer than one page", { timeout: 120_000 }, async () => {
    const prefix = `generated/${randomUUID()}/` as const;
    const written: string[] = [];
    for (let from = 0; from < 1_005; from += 50) {
      const stems = Array.from({ length: Math.min(50, 1_005 - from) }, (_, i) => from + i);
      written.push(
        ...(await Promise.all(
          stems.map((i) => store.put(`${prefix}1/${i}/1`, Buffer.from("x"), "image/png")),
        )),
      );
    }

    expect([...expectOk(await store.list(prefix))].sort()).toEqual(written.sort());
  });

  it("lists only the prefix it is given, and what is left after a delete repeated", async () => {
    const id = randomUUID();
    const mine = await store.put(`generated/${id}/1/0/1`, Buffer.from("x"), "image/png");
    const gone = await store.put(`generated/${id}/1/0/2`, Buffer.from("x"), "image/png");
    await store.put(`generated/${id}0/1/0/1`, Buffer.from("x"), "image/png");

    await store.delete(gone);
    await store.delete(gone);

    expect(await store.list(`generated/${id}/`)).toEqual(ok([mine]));
    expect(await store.list(`generated/${randomUUID()}/`)).toEqual(ok([]));
  });

  it("returns the key an odd media type gave, which then reads and deletes", async () => {
    const prefix = `generated/${randomUUID()}/` as const;
    const odd = ["text/a b", "text/a%2Bb", "text/a&<b", 'text/a"b'];
    const written = await Promise.all(
      odd.map((mediaType, i) => store.put(`${prefix}1/${i}/1`, Buffer.from("x"), mediaType)),
    );

    const listed = expectOk(await store.list(prefix));

    expect([...listed].sort()).toEqual([...written].sort());
    for (const path of listed) {
      expect((await store.read(path)).isOk()).toBe(true);
      await store.delete(path);
    }
    expect(await store.list(prefix)).toEqual(ok([]));
  });
});
