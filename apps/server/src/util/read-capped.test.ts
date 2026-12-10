import { describe, expect, it } from "vitest";
import { readCapped } from "./read-capped.js";

/** A response streaming `chunks`, recording whether the reader cancelled it. */
function streamed(chunks: ReadonlyArray<Uint8Array>): {
  response: Response;
  cancelled: () => boolean;
} {
  let next = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[next];
      next += 1;
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(body), cancelled: () => cancelled };
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("readCapped", () => {
  it("reads a body under the cap whole", async () => {
    const { response, cancelled } = streamed([bytes("hello "), bytes("world")]);

    expect(await readCapped(response, 100)).toEqual({ kind: "whole", text: "hello world" });
    expect(cancelled()).toBe(false);
  });

  it("reads a body of exactly the cap whole", async () => {
    const { response } = streamed([bytes("abc"), bytes("de")]);

    expect(await readCapped(response, 5)).toEqual({ kind: "whole", text: "abcde" });
  });

  it("keeps the first cap bytes of a longer body and cancels the rest", async () => {
    const { response, cancelled } = streamed([bytes("abc"), bytes("defg"), bytes("never read")]);

    expect(await readCapped(response, 5)).toEqual({ kind: "truncated", text: "abcde" });
    expect(cancelled()).toBe(true);
  });

  it("drops a character the cut splits rather than decoding half of it", async () => {
    // "é" is two bytes in UTF-8; a cap of 2 ends between them.
    const { response } = streamed([bytes("aé")]);

    expect(await readCapped(response, 2)).toEqual({ kind: "truncated", text: "a" });
  });

  it("reads a response with no body as empty", async () => {
    expect(await readCapped(new Response(null), 5)).toEqual({ kind: "whole", text: "" });
  });

  it("throws a failing stream's error", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("terminated"));
      },
    });

    await expect(readCapped(new Response(body), 5)).rejects.toThrow("terminated");
  });

  it("returns the head of a cut body when cancelling the rest fails", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(bytes("abcdefg"));
      },
      cancel() {
        throw new TypeError("socket gone");
      },
    });
    const response = new Response(body);

    expect(await readCapped(response, 5)).toEqual({ kind: "truncated", text: "abcde" });
    expect(response.body?.locked).toBe(false);
  });

  it("releases the body's lock on every exit", async () => {
    const whole = streamed([bytes("abc")]).response;
    await readCapped(whole, 5);

    const cut = streamed([bytes("abcdefg")]).response;
    await readCapped(cut, 5);

    const failing = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new TypeError("terminated"));
        },
      }),
    );
    await readCapped(failing, 5).catch(() => undefined);

    expect([whole.body?.locked, cut.body?.locked, failing.body?.locked]).toEqual([
      false,
      false,
      false,
    ]);
  });
});
