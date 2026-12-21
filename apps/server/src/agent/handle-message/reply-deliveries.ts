/**
 * A reply's `reply_deliveries` rows (design/turn-workflow.md → Streaming and
 * delivery): one per target and part, recorded in the transaction that
 * persists the reply. The Inngest turn's persist and the turn workflow's
 * `persistTurn` plan them here.
 */

import { match } from "ts-pattern";
import type { NewReplyDelivery } from "../../transport/store/index.js";
import type { ReplyDeliveryPart } from "../../transport/store/schema.js";

/** A session the reply goes to, and the parts it is owed. */
export interface ReplyTargetParts {
  sessionId: string;
  parts: ReadonlyArray<ReplyDeliveryPart>;
}

/** What the turn's stream left a session: whether it covered the text, and whether media are still owed. */
export interface SessionReach {
  covered: boolean;
  owesMedia: boolean;
}

/** The parts a target is owed: `text`, and `voice` when the turn is in voice mode and its adapter has `sendVoice`. */
export function replyParts(voiceMode: boolean, voice: boolean): ReadonlyArray<ReplyDeliveryPart> {
  return voiceMode && voice ? ["text", "voice"] : ["text"];
}

/**
 * A row per target and part. `text`: `owed` while the session lacks any of it
 * (the text, uncovered, or a generated medium); else `streamed` for a covered
 * session, or `skipped` (`no_text`) when the reply has neither. `voice`:
 * `owed`, or `skipped` (`no_text`) when the reply has no text.
 */
export function planReplyDeliveries(
  targets: ReadonlyArray<ReplyTargetParts>,
  hasText: boolean,
  reach: (sessionId: string) => SessionReach,
): ReadonlyArray<NewReplyDelivery> {
  return targets.flatMap(({ sessionId, parts }) =>
    parts.map((part) =>
      match(part)
        .returnType<NewReplyDelivery>()
        .with("voice", () =>
          hasText
            ? { sessionId, part, status: "owed" }
            : { sessionId, part, status: "skipped", reason: "no_text" },
        )
        .with("text", () => {
          const { covered, owesMedia } = reach(sessionId);
          if (owesMedia || (hasText && !covered)) return { sessionId, part, status: "owed" };
          return covered
            ? { sessionId, part, status: "streamed" }
            : { sessionId, part, status: "skipped", reason: "no_text" };
        })
        .exhaustive(),
    ),
  );
}
