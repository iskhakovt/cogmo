import { describe, expect, it } from "vitest";
import { mockAttachmentStore, toolCallContext } from "../test/factories.js";
import { strayObjects, turnObjectPrefix, writeGeneratedObject } from "./generated-objects.js";

const BYTES = Buffer.from("x");
const ATTEMPT = { iteration: 2, position: 0, lease: 11 };

describe("writeGeneratedObject", () => {
  it("writes a turn's object under its turn, call and attempt, with the call's signal", async () => {
    const store = mockAttachmentStore();
    const ctx = toolCallContext("k", { turnId: "turn-1", attempt: ATTEMPT });

    expect(await writeGeneratedObject(store, BYTES, "image/png", ctx)).toBe(
      "generated/turn-1/2/0/11.png",
    );
    expect(store.put).toHaveBeenCalledWith("generated/turn-1/2/0/11", BYTES, "image/png", {
      signal: ctx.signal,
    });
  });

  it.each([
    ["no context", undefined],
    ["no turn", toolCallContext("k", { attempt: ATTEMPT })],
    ["no attempt", toolCallContext("k", { turnId: "turn-1" })],
  ])("uploads under a key of its own with %s", async (_, ctx) => {
    const store = mockAttachmentStore();

    await writeGeneratedObject(store, BYTES, "image/png", ctx);

    expect(store.put).not.toHaveBeenCalled();
    expect(store.upload).toHaveBeenCalledWith(
      BYTES,
      "image/png",
      "generated",
      ctx === undefined ? {} : { signal: ctx.signal },
    );
  });
});

describe("strayObjects", () => {
  const at = (rest: string) => `${turnObjectPrefix("turn-1")}${rest}`;
  const settled = (lease: number, text: string | null, position = 0) => ({
    iteration: 1,
    position,
    lease,
    text,
  });

  it("names a superseded attempt's object and one of a call that never settled", () => {
    const paths = [at("1/0/1.png"), at("1/0/2.png"), at("1/1/1.bin")];

    expect(strayObjects("turn-1", paths, [settled(2, `{"path":"${at("1/0/2.png")}"}`)])).toEqual([
      at("1/0/1.png"),
      at("1/1/1.bin"),
    ]);
  });

  it("keeps the object of an attempt whose call settled, whatever the result says", () => {
    const paths = [at("1/0/2.png"), at("1/1/3.bin")];

    expect(strayObjects("turn-1", paths, [settled(2, "failed"), settled(3, null, 1)])).toEqual([]);
  });

  it("compares iteration, position and lease whole", () => {
    const paths = [at("1/0/12.png"), at("11/0/2.png"), at("1/10/2.png")];

    expect(strayObjects("turn-1", paths, [settled(2, null)])).toEqual(paths);
  });

  it("keeps an object a settled result names under another attempt, escaped or not", () => {
    const odd = at('1/0/1.a"b');
    const paths = [at("1/0/1.png"), odd];

    expect(
      strayObjects("turn-1", paths, [
        settled(9, `see ${at("1/0/1.png")}`),
        settled(9, JSON.stringify({ path: odd }), 1),
      ]),
    ).toEqual([]);
  });

  it.each([
    "generated/0193c1d2-0000-7000-8000-000000000000.png",
    "generated/turn-10/1/0/1.png",
    at("1/0/1"),
    at("1/0/1."),
    at("1/0/x.png"),
    at("01/0/1.png"),
    at("0/0/1.png"),
    at("1/0/0.png"),
    at("1/0/1/2.png"),
    at("1/0/1.png/more"),
    at("notes.txt"),
  ])("keeps %s, which is no attempt's key of the turn", (path) => {
    expect(strayObjects("turn-1", [path], [])).toEqual([]);
  });
});
