/**
 * A reply's `reply_deliveries` rows (design/turn-workflow.md → Streaming and
 * delivery): one per target and part, recorded in the transaction that
 * persists the reply. The Inngest turn's persist and the turn workflow's
 * `persistTurn` plan them here.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { NewReplyDelivery } from "../../transport/store/index.js";
import type { ReplyDeliveryPart } from "../../transport/store/schema.js";

/** A session the reply goes to, the parts it is owed, and whether its adapter has a batch `deliver`. */
export interface ReplyTargetParts {
  sessionId: string;
  parts: ReadonlyArray<ReplyDeliveryPart>;
  /** The only way a generated medium reaches a session after its stream. */
  batch: boolean;
}

/**
 * What the turn's stream left one session: whether it covered the reply's
 * text, and which of the reply's generated media its handle sent, as
 * positions in the reply's media list ({@link replyMediaPaths}'s order).
 */
export interface SessionStream {
  sessionId: string;
  textCovered: boolean;
  mediaSent: ReadonlyArray<number>;
}

/** The reply as planning reads it: whether it has text, and how many generated media it holds. */
export interface ReplyShape {
  hasText: boolean;
  mediaCount: number;
}

/** The parts a target is owed: `text`, and `voice` when the turn is in voice mode and its adapter has `sendVoice`. */
export function replyParts(voiceMode: boolean, voice: boolean): ReadonlyArray<ReplyDeliveryPart> {
  return voiceMode && voice ? ["text", "voice"] : ["text"];
}

/** The positions of `media` that `sent` holds. */
export function sentPositions(
  media: ReadonlyArray<string>,
  sent: ReadonlyArray<string>,
): ReadonlyArray<number> {
  return media.flatMap((path, position) => (sent.includes(path) ? [position] : []));
}

/**
 * A row per target and part. A session owes media when a medium its handle
 * didn't send can still reach it: its text uncovered, or its adapter with a
 * batch `deliver`. `text`: `owed` while the session lacks the text or owes
 * media; else `streamed` for covered text, or `skipped` (`no_text`). `voice`:
 * `owed`, or `skipped` (`no_text`) when the reply has no text. A session the
 * stream never reached has its text uncovered and no medium sent.
 */
export function planReplyDeliveries(
  targets: ReadonlyArray<ReplyTargetParts>,
  reply: ReplyShape,
  streams: ReadonlyArray<SessionStream>,
): ReadonlyArray<NewReplyDelivery> {
  const bySession = new Map(streams.map((stream) => [stream.sessionId, stream]));
  return targets.flatMap(({ sessionId, parts, batch }) => {
    const stream = bySession.get(sessionId);
    const textCovered = stream?.textCovered ?? false;
    const sent = new Set(stream?.mediaSent ?? []);
    const unsent = R.range(0, reply.mediaCount).some((position) => !sent.has(position));
    const owesMedia = (batch || !textCovered) && unsent;
    return parts.map((part) =>
      match(part)
        .returnType<NewReplyDelivery>()
        .with("voice", () =>
          reply.hasText
            ? { sessionId, part, status: "owed" }
            : { sessionId, part, status: "skipped", reason: "no_text" },
        )
        .with("text", () => {
          if (owesMedia || (reply.hasText && !textCovered)) {
            return { sessionId, part, status: "owed" };
          }
          return textCovered
            ? { sessionId, part, status: "streamed" }
            : { sessionId, part, status: "skipped", reason: "no_text" };
        })
        .exhaustive(),
    );
  });
}
