/**
 * Where the objects of `generate_image` and `send_document` live
 * (design/turn-workflow.md → Generated objects). A turn's tool call writes
 * `generated/<turn_id>/<iteration>/<position>/<lease>.<ext>`, one key per
 * attempt, so the retention sweep can tell the object a settled call names
 * from a superseded attempt's. A call with no turn attempt writes
 * `generated/<uuid>.<ext>`, which no sweep lists.
 */

import type { AttachmentPrefix, AttachmentStore } from "../transport/attachment-store.js";
import type { ToolCallContext } from "./tools.js";

const GENERATED_PREFIX = "generated" satisfies AttachmentPrefix;

/** The tools that write under a turn's prefix; the sweep lists only turns that called one. */
export const GENERATED_OBJECT_TOOLS: ReadonlyArray<string> = ["generate_image", "send_document"];

/** A settled call of a turn: the attempt that claimed it last, and the text the model read, if any. */
export interface SettledToolCall {
  iteration: number;
  position: number;
  lease: number;
  text: string | null;
}

/** Store a tool's output and return its path. */
export function writeGeneratedObject(
  attachments: Pick<AttachmentStore, "upload" | "put">,
  data: Buffer,
  mediaType: string,
  ctx: ToolCallContext | undefined,
): Promise<string> {
  if (ctx === undefined) {
    return attachments.upload(data, mediaType, GENERATED_PREFIX);
  }
  return attachments.put(
    `${turnObjectPrefix(ctx.turnId)}${attemptKey(ctx.attempt)}`,
    data,
    mediaType,
    {
      signal: ctx.signal,
    },
  );
}

/** The prefix of every object the turn's calls wrote, ending in `/`. */
export function turnObjectPrefix(turnId: string): `${typeof GENERATED_PREFIX}/${string}/` {
  return `${GENERATED_PREFIX}/${turnId}/`;
}

/** The turn whose tool call wrote `path`; null when it isn't an attempt's key. */
export function turnOfObject(path: string): string | null {
  const [, turnId, attempt] = TURN_OBJECT.exec(path) ?? [];
  return turnId !== undefined && attempt !== undefined && ATTEMPT_KEY.test(attempt) ? turnId : null;
}

/**
 * The paths among `paths` that are provably a superseded or unsettled
 * attempt's, in a terminal turn whose settled calls are `settled`. Kept: a
 * path that isn't an attempt's key under the turn's prefix, one whose lease
 * holds a settled call whatever its outcome, and one a settled result names.
 */
export function strayObjects(
  turnId: string,
  paths: ReadonlyArray<string>,
  settled: ReadonlyArray<SettledToolCall>,
): string[] {
  const prefix = turnObjectPrefix(turnId);
  const settledAttempts = new Set(settled.map(attemptKey));
  return paths.filter((path) => {
    const attempt = path.startsWith(prefix) ? ATTEMPT_KEY.exec(path.slice(prefix.length)) : null;
    if (attempt?.[1] === undefined) return false;
    if (settledAttempts.has(attempt[1])) return false;
    return !settled.some(({ text }) => text !== null && names(text, path));
  });
}

/** A turn's id and what follows its prefix (`turnObjectPrefix`). */
const TURN_OBJECT =
  /^generated\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(.+)$/;

/** `<iteration>/<position>/<lease>` as `attemptKey` writes it, positions alone from 0, then the store's extension. */
const ATTEMPT_KEY = /^([1-9]\d*\/(?:0|[1-9]\d*)\/[1-9]\d*)\.[^/]+$/;

function attemptKey(at: { iteration: number; position: number; lease: number }): string {
  return `${at.iteration}/${at.position}/${at.lease}`;
}

/** Whether a result holds the path, as it is or escaped inside the JSON the tools return. */
function names(text: string, path: string): boolean {
  return text.includes(path) || text.includes(JSON.stringify(path).slice(1, -1));
}
