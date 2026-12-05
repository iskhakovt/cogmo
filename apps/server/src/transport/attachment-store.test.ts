import { GetObjectCommand, NoSuchKey, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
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

/**
 * An in-memory bucket behind `S3Client.send`: a put stores the body under its
 * key, a get answers from it, and an absent key raises `NoSuchKey`.
 */
function inMemoryS3(): { store: AttachmentStore; send: Mock; objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      const body = command.input.Body;
      if (!(body instanceof Uint8Array)) throw new Error("expected a byte body");
      objects.set(expectDefined(command.input.Key, "Key"), Uint8Array.from(body));
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const bytes = objects.get(expectDefined(command.input.Key, "Key"));
      if (bytes === undefined) throw new NoSuchKey({ message: "gone", $metadata: {} });
      return { Body: { transformToByteArray: async () => bytes } };
    }
    throw new Error("unexpected command");
  });
  // Only `send` is exercised.
  return { store: createAttachmentStore({ send } as unknown as S3Client, "bucket"), send, objects };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

describe("createAttachmentStore().upload", () => {
  it("writes the bytes under the prefix, a fresh uuid and the media type's extension", async () => {
    const { store, send } = inMemoryS3();
    const data = Buffer.from([1, 2, 3]);

    const path = await store.upload(data, "image/png", "inbound");

    expect(path).toMatch(new RegExp(`^inbound/${UUID.source}\\.png$`));
    const command = expectDefined(send.mock.calls[0], "send call")[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toEqual({
      Bucket: "bucket",
      Key: path,
      Body: data,
      ContentType: "image/png",
    });
  });

  it("honours the caller's prefix", async () => {
    const { store } = inMemoryS3();

    const path = await store.upload(Buffer.from("x"), "image/jpeg", "generated");

    expect(path).toMatch(new RegExp(`^generated/${UUID.source}\\.jpg$`));
  });

  it("names an unknown media type's object by its subtype, keeping the full media type as ContentType", async () => {
    const { store, send } = inMemoryS3();

    const path = await store.upload(Buffer.from("x"), "audio/ogg", "inbound");

    expect(path).toMatch(/\.ogg$/);
    expect(expectDefined(send.mock.calls[0], "send call")[0].input.ContentType).toBe("audio/ogg");
  });

  it("gives every upload its own key", async () => {
    const { store, objects } = inMemoryS3();

    const first = await store.upload(Buffer.from("a"), "image/png", "inbound");
    const second = await store.upload(Buffer.from("a"), "image/png", "inbound");

    expect(first).not.toBe(second);
    expect(objects.size).toBe(2);
  });
});

describe("createAttachmentStore().download", () => {
  it("returns what upload wrote", async () => {
    const { store } = inMemoryS3();
    const data = Buffer.from([0xde, 0xad, 0xbe, 0xef]);

    const path = await store.upload(data, "application/pdf", "inbound");

    expect(await store.download(path)).toEqual(data);
  });

  it("reads the object from the store's bucket", async () => {
    const { store, send } = inMemoryS3();
    const path = await store.upload(Buffer.from("x"), "image/png", "inbound");

    await store.download(path);

    const command = expectDefined(send.mock.calls[1], "get call")[0];
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toEqual({ Bucket: "bucket", Key: path });
  });

  it("throws naming the path when the key is missing", async () => {
    const { store } = inMemoryS3();

    await expect(store.download("inbound/gone.png")).rejects.toThrow(
      "Attachment not found: inbound/gone.png",
    );
  });

  it("throws a transport failure unchanged", async () => {
    const send = vi.fn().mockRejectedValue(new Error("socket hang up"));
    // Only `send` is exercised.
    const store = createAttachmentStore({ send } as unknown as S3Client, "bucket");

    await expect(store.download("inbound/a.png")).rejects.toThrow("socket hang up");
  });

  it("throws naming the path when the response has no body", async () => {
    const send = vi.fn().mockResolvedValue({});
    // Only `send` is exercised.
    const store = createAttachmentStore({ send } as unknown as S3Client, "bucket");

    await expect(store.download("inbound/a.png")).rejects.toThrow(
      "Empty response for: inbound/a.png",
    );
    await expect(store.read("inbound/a.png")).rejects.toThrow("Empty response for: inbound/a.png");
  });

  it("returns a copy the caller can mutate without touching the SDK's bytes", async () => {
    const { store, objects } = inMemoryS3();
    const path = await store.upload(Buffer.from([1, 2, 3]), "image/png", "inbound");

    const bytes = await store.download(path);
    bytes[0] = 9;

    expect(objects.get(path)).toEqual(Uint8Array.from([1, 2, 3]));
    expect(await store.download(path)).toEqual(Buffer.from([1, 2, 3]));
  });
});
