import type { ReplyDeliveryStatus } from "../transport/store/schema.js";

/** The two generated media every case's reply holds, in the reply's order. */
export const CASE_MEDIA = ["generated/first.png", "generated/second.png"] as const;

/**
 * One session's end of a reply with two generated media, and the `text` row
 * both the Inngest turn and the turn workflow record for it: the session's
 * adapter (`batch`), whether the stream covered its text, and the positions of
 * the media its handle sent.
 */
export interface ReplyDeliveryCase {
  name: string;
  hasText: boolean;
  batch: boolean;
  textCovered: boolean;
  mediaSent: ReadonlyArray<number>;
  expected: { status: ReplyDeliveryStatus; reason: "no_text" | null };
}

export const REPLY_DELIVERY_CASES: ReadonlyArray<ReplyDeliveryCase> = [
  {
    name: "covered, batch, one medium sent",
    hasText: true,
    batch: true,
    textCovered: true,
    mediaSent: [0],
    expected: { status: "owed", reason: null },
  },
  {
    name: "uncovered, one medium sent",
    hasText: true,
    batch: true,
    textCovered: false,
    mediaSent: [0],
    expected: { status: "owed", reason: null },
  },
  {
    name: "media only, uncovered, every medium sent",
    hasText: false,
    batch: true,
    textCovered: false,
    mediaSent: [0, 1],
    expected: { status: "skipped", reason: "no_text" },
  },
  {
    name: "covered, no batch, no medium sent",
    hasText: true,
    batch: false,
    textCovered: true,
    mediaSent: [],
    expected: { status: "streamed", reason: null },
  },
  {
    name: "covered, batch, every medium sent",
    hasText: true,
    batch: true,
    textCovered: true,
    mediaSent: [0, 1],
    expected: { status: "streamed", reason: null },
  },
];
