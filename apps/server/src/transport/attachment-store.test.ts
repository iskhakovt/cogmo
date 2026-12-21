import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { describe, expect, it, type Mock, vi } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { type AttachmentStore, createAttachmentStore, mediaTypeToExt } from "./attachment-store.js";

describe("mediaTypeToExt", () => {
  it.each([
    ["image/jpeg", "jpg"],
    ["image/png", "png"],
    ["image/gif", "gif"],
    ["image/webp", "webp"],
    ["image/svg+xml", "svg"],
    ["application/pdf", "pdf"],
    ["application/octet-stream", "bin"],
  ])("maps known media type %s to %s", (input, expected) => {
    expect(mediaTypeToExt(input)).toBe(expected);
  });

  it("falls back to the suffix of an unknown media type", () => {
    expect(mediaTypeToExt("audio/ogg")).toBe("ogg");
    expect(mediaTypeToExt("text/plain")).toBe("plain");
  });

  it("strips suffix modifiers (e.g. +xml)", () => {
    expect(mediaTypeToExt("application/atom+xml")).toBe("atom");
  });

  it("falls back to bin for malformed input", () => {
    expect(mediaTypeToExt("garbage")).toBe("bin");
    expect(mediaTypeToExt("")).toBe("bin");
  });
});

describe("createAttachmentStore().read", () => {
  function store(send: (command: unknown) => Promise<unknown>) {
    // Only `send` is exercised.
    return createAttachmentStore({ send } as unknown as S3Client, "bucket");
  }

  it("returns the object's bytes", async () => {
    const read = await store(async () => ({
      Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) },
    })).read("inbound/a.jpg");
    expect(read._unsafeUnwrap()).toEqual(Buffer.from([1, 2, 3]));
  });

  it("reports a missing key as missing, which no retry changes", async () => {
    const read = await store(async () => {
      throw new NoSuchKey({ message: "gone", $metadata: {} });
    }).read("inbound/a.jpg");
    expect(read._unsafeUnwrapErr()).toEqual({ kind: "missing" });
  });

  it("throws anything else, so the step retries it", async () => {
    const send = vi.fn().mockRejectedValue(new Error("socket hang up"));
    await expect(store(send).read("inbound/a.jpg")).rejects.toThrow("socket hang up");
  });

  it("hands the caller's signal to the GET", async () => {
    const send = vi.fn(async () => ({
      Body: { transformToByteArray: async () => new Uint8Array([1]) },
    }));
    const { signal } = new AbortController();

    await createAttachmentStore({ send } as unknown as S3Client, "bucket").read("inbound/a.jpg", {
      signal,
    });

    expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(GetObjectCommand), {
      abortSignal: signal,
    });
  });
});

describe("createAttachmentStore().delete", () => {
  it("deletes the key from the bucket", async () => {
    const send = vi.fn().mockResolvedValue({});
    await createAttachmentStore({ send } as unknown as S3Client, "bucket").delete(
      "direct-voice/m.ogg",
    );
    const command = expectDefined(send.mock.calls[0], "the delete")[0];
    expect(command).toBeInstanceOf(DeleteObjectCommand);
    expect(command.input).toEqual({ Bucket: "bucket", Key: "direct-voice/m.ogg" });
  });

  it("throws a transient failure, so the caller retries it", async () => {
    const send = vi.fn().mockRejectedValue(new Error("socket hang up"));
    await expect(
      createAttachmentStore({ send } as unknown as S3Client, "bucket").delete("direct-voice/m.ogg"),
    ).rejects.toThrow("socket hang up");
  });
});

describe("createAttachmentStore().put", () => {
  it("writes the bytes under the caller's stem and the media type's extension", async () => {
    const send = vi.fn().mockResolvedValue({});
    const data = Buffer.from([1, 2, 3]);
    const path = await createAttachmentStore({ send } as unknown as S3Client, "bucket").put(
      "normalized/a",
      data,
      "image/jpeg",
    );

    expect(path).toBe("normalized/a.jpg");

    const command = expectDefined(send.mock.calls[0], "send call")[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toEqual({
      Bucket: "bucket",
      Key: "normalized/a.jpg",
      Body: data,
      ContentType: "image/jpeg",
    });
  });
});

const BUCKET = "bucket";

/** The map key of an object in the in-memory store. */
function objectId(bucket: string | undefined, key: string | undefined): string {
  return JSON.stringify([expectDefined(bucket, "Bucket"), expectDefined(key, "Key")]);
}

/**
 * An in-memory S3 behind `S3Client.send`, keyed by bucket and key: a put
 * stores the body, a get answers from it, and an absent object raises
 * `NoSuchKey`.
 */
function inMemoryS3(): {
  store: AttachmentStore;
  send: Mock;
  objectAt: (key: string) => Uint8Array | undefined;
  size: () => number;
} {
  const objects = new Map<string, Uint8Array>();
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      const body = command.input.Body;
      if (!(body instanceof Uint8Array)) throw new Error("expected a byte body");
      objects.set(objectId(command.input.Bucket, command.input.Key), Uint8Array.from(body));
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const bytes = objects.get(objectId(command.input.Bucket, command.input.Key));
      if (bytes === undefined) throw new NoSuchKey({ message: "gone", $metadata: {} });
      return { Body: { transformToByteArray: async () => bytes } };
    }
    throw new Error("unexpected command");
  });
  return {
    // Only `send` is exercised.
    store: createAttachmentStore({ send } as unknown as S3Client, BUCKET),
    send,
    objectAt: (key) => objects.get(objectId(BUCKET, key)),
    size: () => objects.size,
  };
}

/** The input of the `PutObjectCommand` a store sent, by call position. */
function putInput(send: Mock, call: number): PutObjectCommand["input"] {
  const command = expectDefined(send.mock.calls[call], "send call")[0];
  if (!(command instanceof PutObjectCommand)) throw new Error("expected a PutObjectCommand");
  return command.input;
}

/**
 * A store whose `send` answers one `GetObjectCommand` — the configured bucket
 * and `key` — with `answer`, and rejects anything else.
 */
function storeAnswering(key: string, answer: () => Promise<unknown>): AttachmentStore {
  const send = vi.fn(async (command: unknown) => {
    if (
      command instanceof GetObjectCommand &&
      command.input.Bucket === BUCKET &&
      command.input.Key === key
    ) {
      return answer();
    }
    throw new Error("unexpected command");
  });
  // Only `send` is exercised.
  return createAttachmentStore({ send } as unknown as S3Client, BUCKET);
}

describe("createAttachmentStore().upload", () => {
  it("writes the bytes under the prefix and the media type's extension", async () => {
    const { store, send } = inMemoryS3();
    const data = Buffer.from([1, 2, 3]);

    const path = await store.upload(data, "image/png", "inbound");

    expect(path).toMatch(/^inbound\/[^/]+\.png$/);
    expect(putInput(send, 0)).toEqual({
      Bucket: BUCKET,
      Key: path,
      Body: data,
      ContentType: "image/png",
    });
  });

  it("sends the caller's signal with the PUT", async () => {
    const { store, send } = inMemoryS3();
    const signal = new AbortController().signal;

    await store.upload(Buffer.from("x"), "image/png", "generated", { signal });

    expect(expectDefined(send.mock.calls[0], "send call")[1]).toEqual({ abortSignal: signal });
  });

  it("honours the caller's prefix", async () => {
    const { store, send } = inMemoryS3();

    const path = await store.upload(Buffer.from("x"), "image/jpeg", "generated");

    expect(path).toMatch(/^generated\/[^/]+\.jpg$/);
    expect(putInput(send, 0).Key).toBe(path);
  });

  it("names an unknown media type's object by its subtype, keeping the full media type as ContentType", async () => {
    const { store, send } = inMemoryS3();

    const path = await store.upload(Buffer.from("x"), "audio/ogg", "inbound");

    expect(path).toMatch(/^inbound\/[^/]+\.ogg$/);
    expect(putInput(send, 0)).toMatchObject({ Key: path, ContentType: "audio/ogg" });
  });

  it("gives every upload its own key", async () => {
    const { store, objectAt, size } = inMemoryS3();

    const first = await store.upload(Buffer.from("a"), "image/png", "inbound");
    const second = await store.upload(Buffer.from("b"), "image/png", "inbound");

    expect(first).not.toBe(second);
    expect(objectAt(first)).toEqual(Uint8Array.from(Buffer.from("a")));
    expect(objectAt(second)).toEqual(Uint8Array.from(Buffer.from("b")));
    expect(size()).toBe(2);
  });
});

describe("createAttachmentStore().download", () => {
  it("sends the caller's signal with the GET", async () => {
    const { store, send } = inMemoryS3();
    const path = await store.upload(Buffer.from("x"), "image/png", "inbound");
    const signal = new AbortController().signal;

    await store.download(path, { signal });

    expect(expectDefined(send.mock.calls[1], "get call")[1]).toEqual({ abortSignal: signal });
  });

  it("returns what upload wrote to the store's bucket", async () => {
    const { store, objectAt } = inMemoryS3();
    const data = Buffer.from([0xde, 0xad, 0xbe, 0xef]);

    const path = await store.upload(data, "application/pdf", "inbound");

    expect(objectAt(path)).toEqual(Uint8Array.from(data));
    expect(await store.download(path)).toEqual(data);
  });

  it("reads the object from the store's bucket", async () => {
    const { store, send } = inMemoryS3();
    const path = await store.upload(Buffer.from("x"), "image/png", "inbound");

    await store.download(path);

    const command = expectDefined(send.mock.calls[1], "get call")[0];
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toEqual({ Bucket: BUCKET, Key: path });
  });

  it("throws naming the path when the key is missing", async () => {
    const store = storeAnswering("inbound/gone.png", async () => {
      throw new NoSuchKey({ message: "gone", $metadata: {} });
    });

    await expect(store.download("inbound/gone.png")).rejects.toThrow(
      "Attachment not found: inbound/gone.png",
    );
  });

  it("throws a transport failure unchanged", async () => {
    const failure = new Error("socket hang up");
    const store = storeAnswering("inbound/a.png", () => Promise.reject(failure));

    await expect(store.download("inbound/a.png")).rejects.toBe(failure);
  });

  it("throws naming the path when the response has no body", async () => {
    const store = storeAnswering("inbound/a.png", async () => ({}));

    await expect(store.download("inbound/a.png")).rejects.toThrow(
      "Empty response for: inbound/a.png",
    );
    await expect(store.read("inbound/a.png")).rejects.toThrow("Empty response for: inbound/a.png");
  });

  it("returns a copy the caller can mutate without touching the SDK's bytes", async () => {
    const { store, objectAt } = inMemoryS3();
    const path = await store.upload(Buffer.from([1, 2, 3]), "image/png", "inbound");

    const bytes = await store.download(path);
    bytes[0] = 9;

    expect(objectAt(path)).toEqual(Uint8Array.from([1, 2, 3]));
    expect(await store.download(path)).toEqual(Buffer.from([1, 2, 3]));
  });
});
