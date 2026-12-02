import { getEventListeners } from "node:events";
import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { sharedUntilFailure } from "./daemon-lookups.js";
import { unavailable } from "./rejection.js";
import type { LookupFailure } from "./types.js";

/** A load whose result the test settles, and how many times it ran. */
function heldLoad() {
  const settle: Array<(r: Result<string, LookupFailure>) => void> = [];
  const load = vi.fn(
    () => new Promise<Result<string, LookupFailure>>((resolve) => settle.push(resolve)),
  );
  return { load, settle };
}

describe("sharedUntilFailure", () => {
  it("runs one load for concurrent callers and keeps its success", async () => {
    const { load, settle } = heldLoad();
    const shared = sharedUntilFailure(load);
    const signal = new AbortController().signal;

    const first = shared.read(signal);
    const second = shared.read(signal);
    for (const resolve of settle) resolve(ok("linux/amd64"));

    expect((await first)._unsafeUnwrap()).toBe("linux/amd64");
    expect((await second)._unsafeUnwrap()).toBe("linux/amd64");
    expect((await shared.read(signal))._unsafeUnwrap()).toBe("linux/amd64");
    expect(load).toHaveBeenCalledOnce();
  });

  it("shares a failure with the callers waiting on it, then loads again", async () => {
    const { load, settle } = heldLoad();
    const shared = sharedUntilFailure(load);
    const signal = new AbortController().signal;

    const waiting = [shared.read(signal), shared.read(signal)];
    for (const resolve of settle) resolve(err(unavailable("boom")));
    for (const failed of await Promise.all(waiting)) expect(failed.isErr()).toBe(true);

    const retried = shared.read(signal);
    expect(load).toHaveBeenCalledTimes(2);
    for (const resolve of settle.slice(1)) resolve(ok("linux/amd64"));
    expect((await retried)._unsafeUnwrap()).toBe("linux/amd64");
  });

  it("ends an aborted caller's wait at once, without ending the shared load", async () => {
    const { load, settle } = heldLoad();
    const shared = sharedUntilFailure(load);
    const aborting = new AbortController();

    const abandoned = shared.read(aborting.signal);
    const kept = shared.read(new AbortController().signal);
    expect(shared.waiting()).toBe(2);
    aborting.abort(new Error("task socket unregistered"));

    expect(shared.waiting()).toBe(1);
    expect((await abandoned)._unsafeUnwrapErr()).toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("task socket unregistered"),
    });
    for (const resolve of settle) resolve(ok("linux/amd64"));
    expect((await kept)._unsafeUnwrap()).toBe("linux/amd64");
    expect(load).toHaveBeenCalledOnce();
  });

  it("removes a caller's abort listener once the read settles", async () => {
    const { load, settle } = heldLoad();
    const shared = sharedUntilFailure(load);
    const signal = new AbortController().signal;

    const waiting = shared.read(signal);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);
    for (const resolve of settle) resolve(ok("linux/amd64"));
    await waiting;

    expect(getEventListeners(signal, "abort")).toEqual([]);
    expect(shared.waiting()).toBe(0);
  });

  it("answers a caller its loader aborts while starting", async () => {
    const aborting = new AbortController();
    const shared = sharedUntilFailure(() => {
      aborting.abort(new Error("task socket unregistered"));
      return new Promise<Result<string, LookupFailure>>(() => {});
    });

    const answered = await Promise.race([
      shared.read(aborting.signal),
      new Promise<"still waiting">((resolve) => setImmediate(() => resolve("still waiting"))),
    ]);

    expect(answered).toMatchObject({ error: { kind: "unavailable" } });
    expect(shared.waiting()).toBe(0);
  });
});
