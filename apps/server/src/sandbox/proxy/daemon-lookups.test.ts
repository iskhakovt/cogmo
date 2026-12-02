import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { sharedUntilFailure } from "./daemon-lookups.js";
import { unavailable } from "./rejection.js";
import type { LookupFailure } from "./types.js";

setFlagsFromString("--expose-gc");
const gc = z.function().parse(runInNewContext("gc"));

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
    const read = sharedUntilFailure(load);
    const signal = new AbortController().signal;

    const first = read(signal);
    const second = read(signal);
    for (const resolve of settle) resolve(ok("linux/amd64"));

    expect((await first)._unsafeUnwrap()).toBe("linux/amd64");
    expect((await second)._unsafeUnwrap()).toBe("linux/amd64");
    expect((await read(signal))._unsafeUnwrap()).toBe("linux/amd64");
    expect(load).toHaveBeenCalledOnce();
  });

  it("shares a failure with the callers waiting on it, then loads again", async () => {
    const { load, settle } = heldLoad();
    const read = sharedUntilFailure(load);
    const signal = new AbortController().signal;

    const waiting = [read(signal), read(signal)];
    for (const resolve of settle) resolve(err(unavailable("boom")));
    for (const failed of await Promise.all(waiting)) expect(failed.isErr()).toBe(true);

    const retried = read(signal);
    expect(load).toHaveBeenCalledTimes(2);
    for (const resolve of settle.slice(1)) resolve(ok("linux/amd64"));
    expect((await retried)._unsafeUnwrap()).toBe("linux/amd64");
  });

  it("ends an aborted caller's wait without ending the shared load", async () => {
    const { load, settle } = heldLoad();
    const read = sharedUntilFailure(load);
    const aborting = new AbortController();

    const abandoned = read(aborting.signal);
    const kept = read(new AbortController().signal);
    aborting.abort(new Error("task socket unregistered"));

    expect((await abandoned)._unsafeUnwrapErr()).toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("task socket unregistered"),
    });
    for (const resolve of settle) resolve(ok("linux/amd64"));
    expect((await kept)._unsafeUnwrap()).toBe("linux/amd64");
    expect(load).toHaveBeenCalledOnce();
  });

  it("lets go of an aborted caller while the shared load is still pending", async () => {
    const { load, settle } = heldLoad();
    const read = sharedUntilFailure(load);
    const abandon = async () => {
      const aborting = new AbortController();
      const waiting = read(aborting.signal);
      aborting.abort(new Error("task socket unregistered"));
      expect((await waiting).isErr()).toBe(true);
      return new WeakRef(aborting.signal);
    };

    const signal = await abandon();
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();

    expect(signal.deref()).toBeUndefined();
    expect(settle).toHaveLength(1);
  });
});
