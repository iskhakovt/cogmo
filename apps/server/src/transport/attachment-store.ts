import { randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
  NoSuchKey,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { err, ok, type Result } from "neverthrow";

/**
 * The first path segment of every object this store writes. The file
 * workspace shares the bucket and hides these once a private profile exists
 * (`agent/files.ts`), so a new kind of object is added here.
 */
export const ATTACHMENT_PREFIXES = ["generated", "inbound", "normalized", "direct-voice"] as const;

export type AttachmentPrefix = (typeof ATTACHMENT_PREFIXES)[number];

/** A key, without its extension, under one of the store's prefixes. */
export type AttachmentStem = `${AttachmentPrefix}/${string}`;

/**
 * Why an object can never be read: its key is gone, or its bytes, `bytes`
 * long and read in full, don't decrypt. Retrying changes neither.
 */
export type AttachmentUnreadable = { kind: "missing" } | { kind: "undecryptable"; bytes: number };

/**
 * Why a listing has no answer: the bucket failed a request, said more objects
 * follow without saying where, or returned a key as URL-encoded that doesn't
 * decode.
 */
export type AttachmentListFailure =
  { kind: "request_failed"; cause: unknown } | { kind: "cut_short" } | { kind: "undecodable_key" };

/**
 * Binary attachment storage — system-facing, not exposed to agent tools.
 *
 * Used by Transport (upload inbound images) and the orchestrator
 * (load images before sending to LLM). Separate from Service.files
 * which is the agent's text workspace.
 */
export interface AttachmentStore {
  /**
   * Upload bytes to storage. The `prefix` partitions the storage path
   * (`inbound/` for platform uploads, `generated/` for agent-generated
   * content, etc.). `signal` aborts the request.
   */
  upload(
    data: Buffer,
    mediaType: string,
    prefix: AttachmentPrefix,
    opts?: { signal?: AbortSignal },
  ): Promise<string>;
  /**
   * Write bytes under a caller-chosen key stem, replacing any object there,
   * and return the path: the stem plus the extension the store gives
   * `mediaType`, as `upload` does. A stem derived from durable state (an
   * original's key, a content digest) makes a retried write land on the same
   * object. `signal` aborts the request.
   */
  put(
    stem: AttachmentStem,
    data: Buffer,
    mediaType: string,
    opts?: { signal?: AbortSignal },
  ): Promise<string>;
  /** `signal` aborts the GET. */
  download(path: string, opts?: { signal?: AbortSignal }): Promise<Buffer>;
  /**
   * The object's bytes, or why it can never be read. A transient failure (the
   * bucket unreachable, a timeout) throws, so a retry reads it, and so does
   * `signal` aborting the GET.
   */
  read(
    path: string,
    opts?: { signal?: AbortSignal },
  ): Promise<Result<Buffer, AttachmentUnreadable>>;
  /**
   * Remove the object at `path`. A missing object is already removed, so a
   * repeat, or two calls at once, succeed; a transient failure throws.
   * `signal` aborts the request.
   */
  delete(path: string, opts?: { signal?: AbortSignal }): Promise<void>;
  /**
   * Every path that starts with `prefix`, read to the listing's end, or why
   * a page of it failed, `signal` aborting the request included. End the
   * prefix in `/`: `a/1` also matches `a/10`.
   */
  list(
    prefix: string,
    opts?: { signal?: AbortSignal },
  ): Promise<Result<ReadonlyArray<string>, AttachmentListFailure>>;
}

const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "application/octet-stream": "bin",
};

export function mediaTypeToExt(mediaType: string): string {
  return MIME_EXT[mediaType] ?? mediaType.split("/")[1]?.split("+")[0] ?? "bin";
}

/** Keys as `EncodingType: "url"` returns them: percent-encoded, a space as `+`. */
function decodeKeys(
  keys: ReadonlyArray<string>,
): Result<ReadonlyArray<string>, AttachmentListFailure> {
  try {
    return ok(keys.map((key) => decodeURIComponent(key.replaceAll("+", " "))));
  } catch (error) {
    if (error instanceof URIError) return err({ kind: "undecodable_key" });
    throw error;
  }
}

/**
 * S3-backed attachment store.
 */
export function createAttachmentStore(client: S3Client, bucket: string): AttachmentStore {
  async function getObject(
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<Buffer, AttachmentUnreadable>> {
    try {
      const response = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: path }),
        signal !== undefined ? { abortSignal: signal } : {},
      );
      const body = response.Body;
      if (!body) throw new Error(`Empty response for: ${path}`);
      return ok(Buffer.from(await body.transformToByteArray()));
    } catch (e) {
      if (e instanceof NoSuchKey) return err({ kind: "missing" });
      throw e;
    }
  }

  async function putObject(
    stem: string,
    data: Buffer,
    mediaType: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const path = `${stem}.${mediaTypeToExt(mediaType)}`;
    await client.send(
      new PutObjectCommand({ Bucket: bucket, Key: path, Body: data, ContentType: mediaType }),
      signal !== undefined ? { abortSignal: signal } : {},
    );
    return path;
  }

  async function listPage(
    prefix: string,
    token: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Result<ListObjectsV2CommandOutput, AttachmentListFailure>> {
    try {
      return ok(
        await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            // A key can hold characters XML can't, such as a control character.
            EncodingType: "url",
            ...(token !== undefined && { ContinuationToken: token }),
          }),
          signal !== undefined ? { abortSignal: signal } : {},
        ),
      );
    } catch (cause) {
      return err({ kind: "request_failed", cause });
    }
  }

  return {
    async upload(data, mediaType, prefix, opts) {
      return putObject(`${prefix}/${randomUUID()}`, data, mediaType, opts?.signal);
    },

    put: (stem, data, mediaType, opts) => putObject(stem, data, mediaType, opts?.signal),

    async download(path, opts) {
      const bytes = await getObject(path, opts?.signal);
      if (bytes.isErr()) throw new Error(`Attachment not found: ${path}`);
      return bytes.value;
    },

    read: (path, opts) => getObject(path, opts?.signal),

    async delete(path, opts) {
      // S3 answers a missing key's delete with success.
      await client.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: path }),
        opts?.signal !== undefined ? { abortSignal: opts.signal } : {},
      );
    },

    async list(prefix, opts) {
      const paths: string[] = [];
      let token: string | undefined;
      do {
        const listed = await listPage(prefix, token, opts?.signal);
        if (listed.isErr()) return err(listed.error);
        const page = listed.value;
        const keys = (page.Contents ?? []).map(({ Key }) => Key).filter((key) => key !== undefined);
        const decoded = page.EncodingType === "url" ? decodeKeys(keys) : ok(keys);
        if (decoded.isErr()) return err(decoded.error);
        paths.push(...decoded.value);
        token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
        if (page.IsTruncated === true && !token) return err({ kind: "cut_short" });
      } while (token !== undefined);
      return ok(paths);
    },
  };
}
