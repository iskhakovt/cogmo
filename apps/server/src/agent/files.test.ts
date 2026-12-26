import {
  GetObjectCommand,
  type GetObjectCommandInput,
  HeadObjectCommand,
  type HeadObjectCommandInput,
  ListObjectsV2Command,
  type ListObjectsV2CommandInput,
  NoSuchKey,
  NotFound,
  PutObjectCommand,
  type PutObjectCommandInput,
} from "@aws-sdk/client-s3";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { encryptBuffer, isEncrypted } from "../secrets/blob-envelope.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "../secrets/encryption.js";
import { expectDefined } from "../test/assertions.js";
import { createFileWorkspace, describeFileError, type FileWorkspace } from "./files.js";

type S3Command = HeadObjectCommand | GetObjectCommand | PutObjectCommand | ListObjectsV2Command;

type CommandLog =
  | { kind: "head"; input: HeadObjectCommandInput }
  | { kind: "get"; input: GetObjectCommandInput }
  | { kind: "put"; input: PutObjectCommandInput }
  | { kind: "list"; input: ListObjectsV2CommandInput };

/**
 * Subset of the SDK's response shapes that `createFileWorkspace` actually
 * reads. Decoupled from the SDK's union types — the production code
 * only touches `Body.transformTo*` and `LastModified`, so a structural
 * stub avoids having to fabricate full ReadableStream + SdkStreamMixin
 * conformance in tests.
 */
interface StreamLike {
  transformToString?: (encoding?: string) => Promise<string>;
  transformToByteArray?: () => Promise<Uint8Array>;
}
interface GetResponse {
  Body?: StreamLike;
  LastModified?: Date;
}
interface HeadResponse {
  LastModified?: Date;
}
interface PutResponse {
  ETag?: string;
}
interface ListResponse {
  Contents?: ReadonlyArray<{ Key?: string; Size?: number; LastModified?: Date }>;
  NextContinuationToken?: string;
}

interface Routes {
  head?: (input: HeadObjectCommandInput) => HeadResponse;
  get?: (input: GetObjectCommandInput) => GetResponse;
  put?: (input: PutObjectCommandInput) => PutResponse;
  list?: (input: ListObjectsV2CommandInput) => ListResponse;
}

/**
 * Build a fake S3Client that dispatches by command class to per-kind
 * handlers and records every call. Default `head` rejects with
 * `NotFound`, modelling a fresh bucket; default `get` rejects with
 * `NoSuchKey`; default `put` accepts with `{}`; default `list`
 * returns no contents.
 */
function s3Mock(routes: Routes = {}) {
  const calls: CommandLog[] = [];
  const send = vi.fn(async (cmd: S3Command, _options?: unknown) => {
    if (cmd instanceof HeadObjectCommand) {
      calls.push({ kind: "head", input: cmd.input });
      if (!routes.head) throw new NotFound({ $metadata: {}, message: "" });
      return await routes.head(cmd.input);
    }
    if (cmd instanceof GetObjectCommand) {
      calls.push({ kind: "get", input: cmd.input });
      if (!routes.get) throw new NoSuchKey({ $metadata: {}, message: "" });
      return await routes.get(cmd.input);
    }
    if (cmd instanceof PutObjectCommand) {
      calls.push({ kind: "put", input: cmd.input });
      if (!routes.put) return {};
      return await routes.put(cmd.input);
    }
    if (cmd instanceof ListObjectsV2Command) {
      calls.push({ kind: "list", input: cmd.input });
      if (!routes.list) return { Contents: [] };
      return await routes.list(cmd.input);
    }
    // S3Command is the union of the four classes above — this branch is unreachable.
    throw new Error("Unhandled S3 command");
  });
  const client = { send, destroy: vi.fn() } as never;
  return { client, send, calls };
}

function body(content: string): StreamLike {
  return rawBody(Buffer.from(content, "utf-8"));
}

function bytesBody(bytes: Uint8Array): StreamLike {
  return { transformToByteArray: async () => bytes };
}

/** Stored bytes readable either way, decoded as the SDK decodes them. */
function rawBody(bytes: Uint8Array): StreamLike {
  return {
    transformToString: async () => Buffer.from(bytes).toString("utf-8"),
    transformToByteArray: async () => bytes,
  };
}

function testKey(): Uint8Array {
  return deriveMasterKey(parseMasterKey(generateMasterKey()), "cogmo/s3-objects/v1");
}

/** One conversation's files namespace over `client`. */
function conversationFiles(
  client: never,
  bucket: string,
  encryption?: { key: Uint8Array },
): ReturnType<FileWorkspace["forConversation"]> {
  return createFileWorkspace(client, bucket, async () => false, encryption).forConversation(
    "conv-1",
  );
}

const T0 = new Date("2026-05-19T10:00:00Z");
const T1 = new Date("2026-05-19T11:00:00Z");

it("says a private profile can only read the workspace", () => {
  expect(describeFileError({ kind: "private_profile" })).toContain("it can only be read here");
});

describe("createFileWorkspace.read", () => {
  it("returns file content from S3 GET", async () => {
    const { client, calls } = s3Mock({
      get: () => ({ Body: body("hello world"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    const result = await files.read("notes/test.md");

    expect(result).toEqual(ok("hello world"));
    expect(calls).toEqual([{ kind: "get", input: { Bucket: "bucket", Key: "notes/test.md" } }]);
  });

  it("returns not_found on NoSuchKey", async () => {
    const { client } = s3Mock();
    const files = conversationFiles(client, "bucket");

    const result = await files.read("missing.txt");

    expect(result).toEqual(err({ kind: "not_found", path: "missing.txt" }));
    expect(describeFileError(result._unsafeUnwrapErr())).toBe("File not found: missing.txt");
  });

  it("re-throws non-NoSuchKey errors from GET", async () => {
    const { client } = s3Mock({
      get: () => {
        throw new Error("network error");
      },
    });
    const files = conversationFiles(client, "bucket");

    await expect(files.read("f")).rejects.toThrow("network error");
  });

  it("re-throws non-NotFound errors from HEAD (via write existence check)", async () => {
    const { client } = s3Mock({
      head: () => {
        throw new Error("head exploded");
      },
    });
    const files = conversationFiles(client, "bucket");

    await expect(files.write("f.md", "x")).rejects.toThrow("head exploded");
  });

  it("truncates oversized content and appends a marker", async () => {
    const huge = "x".repeat(150_000);
    const { client } = s3Mock({ get: () => ({ Body: body(huge), LastModified: T0 }) });
    const files = conversationFiles(client, "bucket");

    const result = (await files.read("big.txt"))._unsafeUnwrap();

    expect(result).toContain("[Content truncated");
    expect(result.length).toBeLessThan(huge.length);
  });

  it("truncates on a code-point boundary, never inside a surrogate pair", async () => {
    // The emoji's two UTF-16 units straddle the 100,000-unit limit.
    const content = `${"x".repeat(99_999)}😀${"y".repeat(10)}`;
    const { client } = s3Mock({ get: () => ({ Body: body(content), LastModified: T0 }) });
    const files = conversationFiles(client, "bucket");

    const result = (await files.read("emoji.txt"))._unsafeUnwrap();

    expect(result.isWellFormed()).toBe(true);
    expect(result.startsWith(`${"x".repeat(99_999)}\n\n[Content truncated`)).toBe(true);
  });
});

describe("createFileWorkspace.write", () => {
  it("creates a new file without requiring a prior read", async () => {
    // HEAD returns NotFound by default, so write skips the freshness check.
    const { client, calls } = s3Mock();
    const files = conversationFiles(client, "bucket");

    await files.write("notes/new.md", "fresh content");

    expect(calls.map((c) => c.kind)).toEqual(["head", "put"]);
    const put = calls[1];
    expect(put?.input).toMatchObject({
      Bucket: "bucket",
      Key: "notes/new.md",
      Body: "fresh content",
      ContentType: "text/plain; charset=utf-8",
    });
  });

  it("rejects overwrite of an existing file when it was never read", async () => {
    const { client } = s3Mock({ head: () => ({ LastModified: T0 }) });
    const files = conversationFiles(client, "bucket");

    expect(await files.write("notes/existing.md", "new")).toEqual(
      err({ kind: "not_read", path: "notes/existing.md", op: "overwrite" }),
    );
  });

  it("allows overwrite after read, sending the new bytes through PUT", async () => {
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("original"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("notes/x.md");
    await files.write("notes/x.md", "updated");

    const put = calls.find((c) => c.kind === "put");
    expect(put?.input).toMatchObject({ Key: "notes/x.md", Body: "updated" });
  });

  it("issues a single HEAD per overwrite — existence check and freshness check are one pass", async () => {
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("original"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("notes/x.md");
    await files.write("notes/x.md", "updated");

    expect(calls.filter((c) => c.kind === "head")).toHaveLength(1);
  });

  it("rejects overwrite when the file changed on disk since the read", async () => {
    const { client } = s3Mock({
      head: () => ({ LastModified: T1 }), // mtime is newer than what read captured
      get: vi
        .fn()
        // First GET (the read).
        .mockResolvedValueOnce({ Body: body("original"), LastModified: T0 })
        // Freshness re-fetch sees different bytes.
        .mockResolvedValueOnce({ Body: body("someone else wrote"), LastModified: T1 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("notes/x.md");
    expect(await files.write("notes/x.md", "my edit")).toEqual(
      err({ kind: "stale", path: "notes/x.md", op: "overwrite" }),
    );
  });

  it("allows overwrite when mtime advanced but bytes are identical", async () => {
    // Benign mtime bump — e.g. an idempotent re-upload. Content compare clears it.
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T1 }),
      get: vi
        .fn()
        .mockResolvedValueOnce({ Body: body("same"), LastModified: T0 })
        .mockResolvedValueOnce({ Body: body("same"), LastModified: T1 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("notes/x.md");
    await files.write("notes/x.md", "replacement");

    expect(calls.some((c) => c.kind === "put")).toBe(true);
  });

  it("rejects overwrite when the read returned a truncated view", async () => {
    const huge = "y".repeat(150_000);
    const { client } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body(huge), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("big.txt"); // returns truncated marker, caches isPartialView
    expect(await files.write("big.txt", "short replacement")).toEqual(
      err({ kind: "partial_view", path: "big.txt", op: "overwrite" }),
    );
  });

  it("read always issues a fresh GET, even after a write populated the cache", async () => {
    // The cache exists to gate edits/overwrites, not to serve reads. If disk
    // and cache diverge (e.g. another process wrote in between), read must
    // surface the on-disk bytes — pinning so a future "optimization" that
    // serves read from cache has to consciously update this contract.
    const { client, calls } = s3Mock({
      get: () => ({ Body: body("from disk"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.write("notes/x.md", "from write");
    const result = await files.read("notes/x.md");

    expect(result).toEqual(ok("from disk"));
    expect(calls.filter((c) => c.kind === "get")).toHaveLength(1);
  });

  it("writing populates the read cache so a subsequent edit works without re-reading", async () => {
    // Stateful HEAD: starts as NotFound (so write creates), flips to Found
    // after PUT (so the follow-up edit sees the file as still present).
    let exists = false;
    const { client, calls } = s3Mock({
      head: () => {
        if (!exists) throw new NotFound({ $metadata: {}, message: "" });
        return { LastModified: T0 };
      },
      put: () => {
        exists = true;
        return {};
      },
    });
    const files = conversationFiles(client, "bucket");

    await files.write("notes/n.md", "alpha beta gamma");
    expect(await files.edit("notes/n.md", "beta", "BETA")).toEqual(ok(undefined));

    const puts = calls.filter((c) => c.kind === "put");
    expect(puts).toHaveLength(2);
    expect(puts[1]?.input).toMatchObject({ Body: "alpha BETA gamma" });
  });
});

describe("createFileWorkspace.edit", () => {
  it("rejects edit when the file no longer exists on disk since the read", async () => {
    // GET succeeds for the initial read; HEAD on the subsequent edit returns
    // NotFound, modelling an external deletion between read and edit. Edit
    // must surface this rather than silently recreating the file from cache.
    const { client } = s3Mock({
      get: () => ({ Body: body("contents"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    expect(await files.edit("f.md", "contents", "new contents")).toEqual(
      err({ kind: "missing_for_edit", path: "f.md" }),
    );
  });

  it("rejects edit with an empty old_string at the service layer", async () => {
    // Defense in depth: the tool schema rejects empty strings with Zod, but a
    // direct service caller (e.g. a skill) goes around the schema and the
    // service must still refuse.
    const { client } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("contents"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    expect(await files.edit("f.md", "", "x")).toEqual(
      err({ kind: "empty_old_string", path: "f.md" }),
    );
  });

  it("rejects edit when the file was not read first", async () => {
    const { client } = s3Mock({ head: () => ({ LastModified: T0 }) });
    const files = conversationFiles(client, "bucket");

    expect(await files.edit("f.md", "a", "b")).toEqual(
      err({ kind: "not_read", path: "f.md", op: "edit" }),
    );
  });

  it("rejects edit when the read returned a truncated view", async () => {
    const huge = `prefix ${"y".repeat(150_000)} needle ${"z".repeat(50_000)}`;
    const { client } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body(huge), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("big.txt");
    expect(await files.edit("big.txt", "needle", "found")).toEqual(
      err({ kind: "partial_view", path: "big.txt", op: "edit" }),
    );
  });

  it("rejects edit when old_string is absent", async () => {
    const { client } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("alpha"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    expect(await files.edit("f.md", "missing", "x")).toEqual(
      err({ kind: "old_string_not_found", path: "f.md" }),
    );
  });

  it("rejects edit when old_string is ambiguous and replace_all is not set", async () => {
    const { client } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("foo foo"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    const result = await files.edit("f.md", "foo", "bar");

    expect(result).toEqual(err({ kind: "ambiguous_old_string", path: "f.md", occurrences: 2 }));
    expect(describeFileError(result._unsafeUnwrapErr())).toContain("old_string appears 2 times");
  });

  it("replaces the single occurrence by default", async () => {
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("Hello, world!"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    await files.edit("f.md", "world", "there");

    const put = calls.find((c) => c.kind === "put");
    expect(put?.input).toMatchObject({ Body: "Hello, there!" });
  });

  it("replaces every occurrence with replace_all", async () => {
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("foo foo foo"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    await files.edit("f.md", "foo", "bar", { replaceAll: true });

    const put = calls.find((c) => c.kind === "put");
    expect(put?.input).toMatchObject({ Body: "bar bar bar" });
  });

  it("rejects when old_string equals new_string", async () => {
    const { client } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("alpha"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    expect(await files.edit("f.md", "alpha", "alpha")).toEqual(
      err({ kind: "identical_strings", path: "f.md" }),
    );
  });

  it("rejects edit when the file changed on disk since the read", async () => {
    const { client } = s3Mock({
      head: () => ({ LastModified: T1 }),
      get: vi
        .fn()
        .mockResolvedValueOnce({ Body: body("original needle"), LastModified: T0 })
        .mockResolvedValueOnce({ Body: body("rewritten"), LastModified: T1 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    expect(await files.edit("f.md", "needle", "thread")).toEqual(
      err({ kind: "stale", path: "f.md", op: "edit" }),
    );
  });

  it("after a successful edit, the cache reflects the new bytes — chained edits work", async () => {
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("one two three"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.read("f.md");
    await files.edit("f.md", "two", "TWO");
    await files.edit("f.md", "three", "THREE");

    const puts = calls.filter((c) => c.kind === "put");
    expect(puts.at(-1)?.input).toMatchObject({ Body: "one TWO THREE" });
  });
});

describe("createFileWorkspace — read state is per conversation", () => {
  function existingFile(content: string) {
    return s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body(content), LastModified: T0 }),
    });
  }

  it("a read in one conversation gates a later turn's write in the same conversation", async () => {
    const { client, calls } = existingFile("contents");
    const workspace = createFileWorkspace(client, "bucket", async () => false);

    await workspace.forConversation("conv-a").read("f.md");

    expect(await workspace.forConversation("conv-a").write("f.md", "x")).toEqual(ok(undefined));
    expect(calls.filter((c) => c.kind === "put")).toHaveLength(1);
  });

  it("a read in one conversation does not open a write in another", async () => {
    const { client, calls } = existingFile("contents");
    const workspace = createFileWorkspace(client, "bucket", async () => false);

    await workspace.forConversation("conv-a").read("f.md");

    expect(await workspace.forConversation("conv-b").write("f.md", "x")).toEqual(
      err({ kind: "not_read", path: "f.md", op: "overwrite" }),
    );
    expect(calls.some((c) => c.kind === "put")).toBe(false);
  });

  it("a run's namespace sees neither a conversation's reads nor another run's", async () => {
    const { client } = existingFile("contents");
    const workspace = createFileWorkspace(client, "bucket", async () => false);
    await workspace.forConversation("conv-a").read("f.md");
    const first = workspace.forRun();
    await first.read("f.md");

    expect(await workspace.forRun().write("f.md", "x")).toEqual(
      err({ kind: "not_read", path: "f.md", op: "overwrite" }),
    );
    expect(await first.write("f.md", "x")).toEqual(ok(undefined));
  });
});

describe("createFileWorkspace.write — bytes already stored", () => {
  it("succeeds unread when the stored bytes equal the content, without a PUT", async () => {
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("same bytes"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    expect(await files.write("notes/x.md", "same bytes")).toEqual(ok(undefined));
    expect(calls.some((c) => c.kind === "put")).toBe(false);
  });

  it("refuses as unread when the stored bytes cannot be fetched", async () => {
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => {
        throw new Error("storage unavailable");
      },
    });
    const files = conversationFiles(client, "bucket");

    expect(await files.write("notes/x.md", "new bytes")).toEqual(
      err({ kind: "not_read", path: "notes/x.md", op: "overwrite" }),
    );
    expect(calls.some((c) => c.kind === "put")).toBe(false);
  });

  it("rethrows an abort of the fetch of the stored bytes", async () => {
    const caller = new AbortController();
    const reason = new Error("call cancelled");
    const { client } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => {
        caller.abort(reason);
        throw reason;
      },
    });
    const files = conversationFiles(client, "bucket");

    await expect(files.write("notes/x.md", "new bytes", { signal: caller.signal })).rejects.toBe(
      reason,
    );
  });

  it("records the write as read, so an edit follows without a read", async () => {
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("alpha beta"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");

    await files.write("notes/x.md", "alpha beta");

    expect(await files.edit("notes/x.md", "beta", "gamma")).toEqual(ok(undefined));
    expect(calls.find((c) => c.kind === "put")?.input).toMatchObject({ Body: "alpha gamma" });
  });

  it("succeeds over a truncated read and over drifted bytes when the content matches", async () => {
    const huge = "z".repeat(150_000);
    const partial = conversationFiles(
      s3Mock({
        head: () => ({ LastModified: T0 }),
        get: () => ({ Body: body(huge), LastModified: T0 }),
      }).client,
      "bucket",
    );
    await partial.read("big.txt");
    expect(await partial.write("big.txt", huge)).toEqual(ok(undefined));

    const drifted = conversationFiles(
      s3Mock({
        head: () => ({ LastModified: T1 }),
        get: vi
          .fn()
          .mockResolvedValueOnce({ Body: body("original"), LastModified: T0 })
          .mockResolvedValue({ Body: body("theirs"), LastModified: T1 }),
      }).client,
      "bucket",
    );
    await drifted.read("f.md");
    expect(await drifted.write("f.md", "theirs")).toEqual(ok(undefined));
  });

  it("decrypts the stored bytes before comparing", async () => {
    const key = testKey();
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({
        Body: bytesBody(encryptBuffer(Buffer.from("secret note", "utf-8"), key)),
        LastModified: T0,
      }),
    });
    const files = conversationFiles(client, "bucket", { key });

    expect(await files.write("n.md", "secret note")).toEqual(ok(undefined));
    expect(calls.some((c) => c.kind === "put")).toBe(false);
  });

  it("refuses unread when the stored plaintext bytes only decode to the content", async () => {
    const malformed = Uint8Array.of(0xff);
    const plain = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: rawBody(malformed), LastModified: T0 }),
    });
    expect(await conversationFiles(plain.client, "bucket").write("b.bin", "\uFFFD")).toEqual(
      err({ kind: "not_read", path: "b.bin", op: "overwrite" }),
    );
    expect(plain.calls.some((c) => c.kind === "put")).toBe(false);
  });

  it("refuses unread when the decrypted bytes only decode to the content", async () => {
    const malformed = Uint8Array.of(0xff);
    const key = testKey();
    const encrypted = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: rawBody(encryptBuffer(Buffer.from(malformed), key)), LastModified: T0 }),
    });
    expect(
      await conversationFiles(encrypted.client, "bucket", { key }).write("b.bin", "\uFFFD"),
    ).toEqual(err({ kind: "not_read", path: "b.bin", op: "overwrite" }));
    expect(encrypted.calls.some((c) => c.kind === "put")).toBe(false);
  });

  it("refuses unread when the stored bytes differ, or the object is gone by the compare", async () => {
    const differs = conversationFiles(
      s3Mock({
        head: () => ({ LastModified: T0 }),
        get: () => ({ Body: body("other"), LastModified: T0 }),
      }).client,
      "bucket",
    );
    expect(await differs.write("f.md", "mine")).toEqual(
      err({ kind: "not_read", path: "f.md", op: "overwrite" }),
    );

    const gone = conversationFiles(s3Mock({ head: () => ({ LastModified: T0 }) }).client, "bucket");
    expect(await gone.write("f.md", "mine")).toEqual(
      err({ kind: "not_read", path: "f.md", op: "overwrite" }),
    );
  });
});

describe("createFileWorkspace — the caller's signal", () => {
  it("passes the signal to every request a call makes", async () => {
    const { client, send } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: body("a b"), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket");
    const signal = new AbortController().signal;

    await files.read("f.md", { signal });
    await files.write("f.md", "a c", { signal });
    await files.edit("f.md", "c", "d", { signal });
    await files.list("f", { signal });

    expect(send.mock.calls.length).toBeGreaterThanOrEqual(6);
    for (const [, options] of send.mock.calls) {
      expect(options).toEqual({ abortSignal: signal });
    }
  });
});

describe("createFileWorkspace.list", () => {
  it("returns mapped entries with prefix", async () => {
    const { client, calls } = s3Mock({
      list: () => ({
        Contents: [
          { Key: "notes/a.md", Size: 100, LastModified: new Date("2026-01-01") },
          { Key: "notes/b.md", Size: 200, LastModified: new Date("2026-01-02") },
        ],
      }),
    });
    const files = conversationFiles(client, "bucket");

    const result = await files.list("notes/");

    expect(result).toEqual([
      { path: "notes/a.md", size: 100, lastModified: new Date("2026-01-01") },
      { path: "notes/b.md", size: 200, lastModified: new Date("2026-01-02") },
    ]);
    expect(calls[0]?.input).toMatchObject({ Bucket: "bucket", Prefix: "notes/" });
  });

  it("returns empty array when no contents", async () => {
    // S3 omits Contents when the bucket is empty; we model that with an empty list response.
    const { client } = s3Mock({ list: () => ({}) });
    const files = conversationFiles(client, "bucket");

    expect(await files.list()).toEqual([]);
  });

  it("omits prefix when not provided", async () => {
    const { client, calls } = s3Mock({ list: () => ({ Contents: [] }) });
    const files = conversationFiles(client, "bucket");

    await files.list();

    expect(calls[0]?.input).toEqual({ Bucket: "bucket" });
  });
});

describe("createFileWorkspace — client-side encryption", () => {
  it("write encrypts utf-8 bytes and stores with octet-stream content-type", async () => {
    const key = testKey();
    const { client, calls } = s3Mock();
    const files = conversationFiles(client, "bucket", { key });

    await files.write("notes/secret.md", "hello plaintext");

    const put = calls.find((c) => c.kind === "put");
    expect(put?.input).toMatchObject({
      Bucket: "bucket",
      Key: "notes/secret.md",
      ContentType: "application/octet-stream",
    });
    const bodyBytes = put?.input.Body;
    if (!Buffer.isBuffer(bodyBytes)) throw new Error("expected Body to be a Buffer");
    expect(isEncrypted(bodyBytes)).toBe(true);
    expect(bodyBytes.includes(Buffer.from("hello plaintext"))).toBe(false);
  });

  it("read decrypts a blob written by the encrypted writer", async () => {
    const key = testKey();
    const ciphertext = encryptBuffer(Buffer.from("notes content", "utf-8"), key);
    const { client } = s3Mock({
      get: () => ({ Body: bytesBody(ciphertext), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket", { key });

    expect(await files.read("notes/secret.md")).toEqual(ok("notes content"));
  });

  it("read falls back to plaintext for pre-flag files (no magic prefix)", async () => {
    const key = testKey();
    const legacy = Buffer.from("legacy plaintext markdown", "utf-8");
    const { client } = s3Mock({
      get: () => ({ Body: bytesBody(legacy), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket", { key });

    expect(await files.read("notes/legacy.md")).toEqual(ok("legacy plaintext markdown"));
  });

  it("read throws on wrong key", async () => {
    const ciphertext = encryptBuffer(Buffer.from("secret", "utf-8"), testKey());
    const { client } = s3Mock({
      get: () => ({ Body: bytesBody(ciphertext), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket", { key: testKey() });

    await expect(files.read("notes/secret.md")).rejects.toThrow();
  });

  it("write/read round-trip preserves UTF-8 (emoji, non-ASCII)", async () => {
    const key = testKey();
    let stored: Buffer | null = null;
    const { client } = s3Mock({
      head: () => {
        throw new NotFound({ $metadata: {}, message: "" });
      },
      put: (input) => {
        if (Buffer.isBuffer(input.Body)) stored = input.Body;
        return {};
      },
      get: () => {
        if (!stored) throw new Error("no body stored");
        return { Body: bytesBody(stored), LastModified: T0 };
      },
    });
    const files = conversationFiles(client, "bucket", { key });

    const original = "🔒 секрет 密码 — emoji + кириллица + 汉字";
    await files.write("notes/u.md", original);
    expect(await files.read("notes/u.md")).toEqual(ok(original));
  });

  it("edit round-trips through encryption — decrypts on read, re-encrypts on PUT", async () => {
    // Edit goes GET (decrypt) → replace → PUT (encrypt). Confirms the put-side
    // encryption is wired through edit, not only through write.
    const key = testKey();
    const ciphertext = encryptBuffer(Buffer.from("alpha beta gamma", "utf-8"), key);
    const { client, calls } = s3Mock({
      head: () => ({ LastModified: T0 }),
      get: () => ({ Body: bytesBody(ciphertext), LastModified: T0 }),
    });
    const files = conversationFiles(client, "bucket", { key });

    await files.read("notes/secret.md");
    await files.edit("notes/secret.md", "beta", "BETA");

    const put = calls.find((c) => c.kind === "put");
    expect(put?.input.ContentType).toBe("application/octet-stream");
    const written = put?.input.Body;
    if (!Buffer.isBuffer(written)) throw new Error("expected Body to be a Buffer");
    expect(isEncrypted(written)).toBe(true);
    // Plaintext (old or new) must not appear in the ciphertext written back.
    expect(written.includes(Buffer.from("alpha BETA gamma"))).toBe(false);
    expect(written.includes(Buffer.from("alpha beta gamma"))).toBe(false);
  });

  it("list: object keys remain plaintext (matches AWS S3 Encryption Client convention)", async () => {
    const key = testKey();
    const { client } = s3Mock({
      list: () => ({
        Contents: [
          { Key: "notes/sensitive_filename.md", Size: 50, LastModified: new Date("2026-05-09") },
        ],
      }),
    });
    const files = conversationFiles(client, "bucket", { key });

    expect(await files.list("notes/")).toEqual([
      { path: "notes/sensitive_filename.md", size: 50, lastModified: new Date("2026-05-09") },
    ]);
  });
});

describe("createFileWorkspace — attachments in the bucket", () => {
  const KEYS = [
    "direct-voice/m/a.ogg",
    "generated/t/1/0/1.png",
    "generated-notes.md",
    "inbound/a.jpg",
    "normalized/a.jpg",
    "notes/inbound/a.md",
  ];

  function filesOver(attachmentsHidden: () => Promise<boolean>) {
    const s3 = s3Mock({
      get: () => ({ Body: body("bytes"), LastModified: T0 }),
      list: () => ({ Contents: KEYS.map((Key) => ({ Key, Size: 1, LastModified: T0 })) }),
    });
    return {
      ...s3,
      files: createFileWorkspace(s3.client, "bucket", attachmentsHidden).forRun(),
    };
  }

  it("lists and reads them while they aren't hidden", async () => {
    const { files } = filesOver(async () => false);

    expect((await files.list()).map((f) => f.path)).toEqual(KEYS);
    expect(await files.read("inbound/a.jpg")).toEqual(ok("bytes"));
  });

  it("lists only the workspace's own files once they are hidden", async () => {
    const { files } = filesOver(async () => true);

    expect((await files.list()).map((f) => f.path)).toEqual([
      "generated-notes.md",
      "notes/inbound/a.md",
    ]);
  });

  it.each([
    "inbound/a.jpg",
    "generated/t/1/0/1.png",
    "normalized/a.jpg",
    "direct-voice/m/a.ogg",
    "/inbound/a.jpg",
    "./inbound/a.jpg",
    "notes/../inbound/a.jpg",
    "//inbound//a.jpg",
  ])("answers a read of %s as not found, without fetching it", async (path) => {
    const { files, calls } = filesOver(async () => true);

    expect(await files.read(path)).toEqual(err({ kind: "not_found", path }));
    expect(calls).toEqual([]);
  });

  it.each(["inbound/a.jpg", "generated/new.md", "./normalized/a.jpg", "generated/../notes.md"])(
    "refuses a write and an edit of %s, without reaching the bucket",
    async (path) => {
      let hidden = false;
      const { files, calls } = filesOver(async () => hidden);
      await files.read(path);
      hidden = true;
      calls.length = 0;

      const refused = err({ kind: "attachment_path", path });
      expect(await files.write(path, "bytes")).toEqual(refused);
      expect(await files.edit(path, "bytes", "x")).toEqual(refused);
      expect(calls).toEqual([]);
    },
  );

  it("shows and reads a file named like a prefix", async () => {
    const s3 = s3Mock({
      get: () => ({ Body: body("bytes"), LastModified: T0 }),
      list: () => ({
        Contents: ["generated", "inbound/a.jpg"].map((Key) => ({ Key, LastModified: T0 })),
      }),
    });
    const files = createFileWorkspace(s3.client, "bucket", async () => true).forRun();

    expect((await files.list()).map((f) => f.path)).toEqual(["generated"]);
    expect(await files.read("generated")).toEqual(ok("bytes"));
  });

  it("lists nothing under a hidden prefix, without reaching the bucket", async () => {
    const { files, calls } = filesOver(async () => true);

    expect(await files.list("inbound/")).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("reads on past pages of hidden keys to the first file", async () => {
    const pages: Record<string, ListResponse> = {
      first: { Contents: [{ Key: "generated/a.png" }], NextContinuationToken: "second" },
      second: { Contents: [{ Key: "inbound/a.jpg" }], NextContinuationToken: "third" },
      third: { Contents: [{ Key: "notes/a.md" }], NextContinuationToken: "fourth" },
    };
    const { client, calls } = s3Mock({
      list: ({ ContinuationToken }) => expectDefined(pages[ContinuationToken ?? "first"], "page"),
    });
    const files = createFileWorkspace(client, "bucket", async () => true).forRun();

    expect((await files.list()).map((f) => f.path)).toEqual(["notes/a.md"]);
    expect(calls).toHaveLength(3);
  });

  it("reads the workspace's own files without asking", async () => {
    const hidden = vi.fn().mockResolvedValue(true);
    const { files } = filesOver(hidden);

    expect(await files.read("notes/inbound/a.md")).toEqual(ok("bytes"));
    expect(hidden).not.toHaveBeenCalled();
  });
});
