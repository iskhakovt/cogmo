import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { logger } from "../../logger.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { PublishRefusedError } from "../../temporal/publisher.js";
import { expectDefined } from "../../test/assertions.js";
import { announceReply } from "./announce-reply.js";

const MARKER = "Lives in Berlin";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
      const { err } = z
        .object({ err: z.unknown() })
        .parse(expectDefined(logged.mock.calls[0], "log call")[0]);
      // A raw error's message is not enumerable, so it is told apart by class.
      expect(err).not.toBeInstanceOf(Error);
      expect(JSON.stringify(err)).not.toContain(MARKER);
    },
  );

  it("logs no text of an attempt it retries", async () => {
    vi.stubEnv("RETRY_DISABLED", "false");
    vi.spyOn(Math, "random").mockReturnValue(0);
    const publisher = mock<EventPublisher>();
    publisher.send.mockRejectedValueOnce(
      new DrizzleQueryError("insert", [MARKER], new Error(MARKER)),
    );
    const retried = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    const outcome = await announceReply(
      { publisher },
      { conversationId: "c-1", messageId: "m-1", turnLogger: logger },
    );

    expect(outcome).toEqual({ kind: "announced" });
    expect(retried).toHaveBeenCalledOnce();
    expect(JSON.stringify(retried.mock.calls)).toContain("DrizzleQueryError");
    expect(JSON.stringify(retried.mock.calls)).not.toContain(MARKER);
  });
});
