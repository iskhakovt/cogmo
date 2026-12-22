import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { EventPublisher } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import { PublishRefusedError } from "../../temporal/publisher.js";
import { announceReply } from "./announce-reply.js";

const MARKER = "Lives in Berlin";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("announceReply", () => {
  it.each([
    [
      "an unconfirmed send",
      new DrizzleQueryError("insert", [MARKER], new Error(MARKER)),
      "response/ready unconfirmed; this reply may arm no idle timer",
    ],
    [
      "a refusal",
      new PublishRefusedError(`dispatch refused: ${MARKER}`),
      "response/ready refused by the publisher; this reply arms no idle timer",
    ],
  ])(
    "leaves the reply unannounced on %s, and logs no text of the error",
    async (_label, error, message) => {
      const publisher = mock<EventPublisher>();
      publisher.send.mockRejectedValue(error);
      const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);

      const outcome = await announceReply(
        { publisher },
        { conversationId: "c-1", messageId: "m-1", turnLogger: logger },
      );

      expect(outcome).toEqual({ kind: "unannounced" });
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ conversationId: "c-1", messageId: "m-1" }),
        message,
      );
      const [fields] = logged.mock.calls[0] ?? [];
      // An error's message is not enumerable, so it is read off what was logged.
      const { err } = fields as unknown as { err: { message?: string; name: string } };
      expect(err.message).toBeUndefined();
      expect(JSON.stringify(err)).not.toContain(MARKER);
    },
  );
});
