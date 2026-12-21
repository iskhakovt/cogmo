import { ok } from "neverthrow";
import { z } from "zod";
import { describeFileError } from "./files.js";
import type { FileCallOptions } from "./service.js";
import { defineTool, reject, type ToolCallContext } from "./tools.js";

export const readFile = defineTool({
  name: "read_file",
  description:
    "Read a file from the workspace. " +
    "Use to review notes, drafts, or any previously saved content. " +
    "Reading a file is also the prerequisite for editing or overwriting it.",
  // Durable: re-executed on a later step boundary after a same-turn
  // `write_file` or `edit_file`, a non-durable handler would record content
  // the model never saw.
  durable: true,
  // Retry safe: a read.
  retry: "safe",
  parallelSafe: true,
  sideEffectful: false,
  // Legitimate exploration of a workspace touches many files.
  invocationBudget: 10,
  schema: z.object({
    path: z.string().describe("File path (e.g. 'notes/meeting.md')"),
  }),
  handler: async (input, service, ctx) =>
    (await service.files.read(input.path, signalOf(ctx))).orElse((e) =>
      reject(describeFileError(e)),
    ),
});

export const writeFile = defineTool({
  name: "write_file",
  description:
    "Write content to a file in the workspace. Creates the file when it does not exist, " +
    "otherwise overwrites it. To overwrite, read the file in this conversation first so the " +
    "new content reflects the current state. Prefer `edit_file` for changes that only touch " +
    "part of an existing file — overwriting is for fresh files or full rewrites.",
  // Durable: a workspace mutation. Exactly-once matters less for an
  // idempotent overwrite than for edit_file, but caching keeps the
  // persisted tool_result identical to what the model saw instead of
  // whatever a later boundary's re-execution returned.
  durable: true,
  // Retry safe: a write of the same content converges.
  retry: "safe",
  schema: z.object({
    path: z.string().describe("File path (e.g. 'notes/meeting.md')"),
    content: z.string().describe("Content to write"),
  }),
  handler: async (input, service, ctx) => {
    const written = await service.files.write(input.path, input.content, signalOf(ctx));
    if (written.isErr()) return reject(describeFileError(written.error));
    const bytes = new TextEncoder().encode(input.content).length;
    return ok(`Written ${bytes} bytes to ${input.path}`);
  },
});

export const editFile = defineTool({
  name: "edit_file",
  description:
    "Edit a file by replacing `old_string` with `new_string`. Read the file in this " +
    "conversation first. By default `old_string` must occur exactly once — extend it with " +
    "surrounding context to disambiguate, or set `replace_all` to replace every occurrence. " +
    "Fails if the file has been modified since you read it.",
  // Durable: a re-executed edit finds `old_string` already replaced and
  // errors, so on any step boundary after the call a non-durable handler
  // would flip the recorded tool_result from success to error.
  durable: true,
  // Retry once: a second edit applies to the first's result, so it does not converge.
  retry: "once",
  schema: z.object({
    path: z.string().describe("File path (e.g. 'notes/meeting.md')"),
    old_string: z
      .string()
      .min(1)
      .describe("Exact text to find. Must be non-empty and unique unless replace_all."),
    new_string: z.string().describe("Replacement text. May be empty to delete `old_string`."),
    replace_all: z
      .boolean()
      .optional()
      .describe("Replace every occurrence instead of requiring uniqueness."),
  }),
  handler: async (input, service, ctx) => {
    const edited = await service.files.edit(input.path, input.old_string, input.new_string, {
      replaceAll: input.replace_all ?? false,
      ...signalOf(ctx),
    });
    return edited
      .map(() => `Edited ${input.path}`)
      .mapErr((e) => ({ message: describeFileError(e) }));
  },
});

export const listFiles = defineTool({
  name: "list_files",
  description:
    "List files in the workspace, optionally filtered by path prefix. " +
    "Use to see what files exist before reading or to find a specific file.",
  // Durable: re-executed on a later step boundary after a same-turn write, a
  // non-durable handler would record files and sizes the model never saw.
  durable: true,
  // Retry safe: a read.
  retry: "safe",
  parallelSafe: true,
  sideEffectful: false,
  // Legitimate codebase exploration touches many prefixes.
  invocationBudget: 10,
  schema: z.object({
    prefix: z
      .string()
      .optional()
      .describe("Path prefix to filter (e.g. 'notes/' to list only notes)"),
  }),
  handler: async (input, service, ctx) => {
    const entries = await service.files.list(input.prefix, signalOf(ctx));
    if (entries.length === 0) {
      return ok(
        input.prefix ? `No files found with prefix "${input.prefix}".` : "No files in workspace.",
      );
    }
    return ok(
      entries
        .map((e) => {
          const size = e.size < 1024 ? `${e.size}B` : `${(e.size / 1024).toFixed(1)}KB`;
          return `${e.path} (${size}, ${e.lastModified.toISOString()})`;
        })
        .join("\n"),
    );
  },
});

export const fileTools = [readFile, writeFile, editFile, listFiles];

/** The call's signal, as the file service's options. */
function signalOf(ctx: ToolCallContext | undefined): FileCallOptions {
  return ctx !== undefined ? { signal: ctx.signal } : {};
}
