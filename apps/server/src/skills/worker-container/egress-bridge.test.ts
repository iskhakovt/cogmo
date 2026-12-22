import { err, ok, type Result } from "neverthrow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SandboxSession } from "../../sandbox/index.js";
import { EGRESS_SESSION, stubContainerEgress } from "../../test/container-egress.js";
import { type ExecScript, fakeExec } from "../../test/session-harness.js";
import { RUNTIME_PYTHON } from "../protocol.js";
import { sessionNetwork, withEgressBridge } from "./egress-bridge.js";

function sessionWith(script: ExecScript) {
  const session = mock<SandboxSession>();
  session.execStreaming.mockImplementation(async (_cmd, opts) =>
    fakeExec(script, opts?.signal, () => {}),
  );
  return session;
}

const unavailable = (message: string) => ({ message });

afterEach(() => {
  vi.useRealTimers();
});

describe("sessionNetwork", () => {
  it("is the egress socket alone behind the proxy, and the caller's network without one", async () => {
    const proxied = await sessionNetwork(stubContainerEgress(), "bridge");
    const unproxied = await sessionNetwork(undefined, "bridge");

    expect(proxied._unsafeUnwrap()).toEqual(EGRESS_SESSION);
    expect(unproxied._unsafeUnwrap()).toEqual({ network: "bridge" });
  });

  it("errs, rather than fall back, when the session could be given no way out", async () => {
    const egress = stubContainerEgress();
    egress.session.mockResolvedValue(err({ kind: "no_active_ca" }));

    expect((await sessionNetwork(egress, "bridge"))._unsafeUnwrapErr()).toEqual({
      kind: "no_active_ca",
    });
  });
});

describe("withEgressBridge", () => {
  it("starts the bridge first, and waits until it says it listens", async () => {
    const session = mock<SandboxSession>();
    const bridge = fakeExec({ bridge: { says: "" } }, undefined, () => {});
    session.execStreaming.mockResolvedValue(bridge);
    const use = vi.fn(async () => ok("used"));

    const running = withEgressBridge(
      session,
      { egress: stubContainerEgress(), signal: undefined, unavailable },
      use,
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(session.execStreaming).toHaveBeenCalledExactlyOnceWith(
      [RUNTIME_PYTHON, "-I", "-m", "cogmo_skills_runtime.bridge"],
      { workingDir: "/", signal: expect.any(AbortSignal) },
    );
    expect(use).not.toHaveBeenCalled();
    bridge.stdout.push("\u0001");

    expect((await running)._unsafeUnwrap()).toBe("used");
    expect((await bridge.exited).isErr()).toBe(true);
  });

  it("runs nothing in a session whose bridge ends, or says something else", async () => {
    const use = vi.fn(async () => ok("used"));

    for (const bridge of [{ says: "", dies: Promise.resolve() }, { says: "Traceback" }]) {
      const ran = await withEgressBridge(
        sessionWith({ bridge }),
        { egress: stubContainerEgress(), signal: undefined, unavailable },
        use,
      );
      expect(ran._unsafeUnwrapErr().message).toContain("egress bridge did not listen");
    }
    expect(use).not.toHaveBeenCalled();
  });

  it("gives up on a bridge that never says it listens, as an older image's does not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const use = vi.fn(async () => ok("used"));

    const running = withEgressBridge(
      sessionWith({ bridge: { says: "" } }),
      { egress: stubContainerEgress(), signal: undefined, unavailable },
      use,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect((await running)._unsafeUnwrapErr().message).toContain("did not listen");
    expect(use).not.toHaveBeenCalled();
  });

  it("gives up on a launch that never settles, and aborts it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const session = mock<SandboxSession>();
    session.execStreaming.mockReturnValue(new Promise(() => {}));
    const use = vi.fn(async () => ok("used"));

    const running = withEgressBridge(
      session,
      { egress: stubContainerEgress(), signal: undefined, unavailable },
      use,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    const ran = await Promise.race([running, Promise.resolve("still waiting")]);
    expect(ran).toEqual(
      err({
        message: "the session's egress bridge did not start: it took longer than 10 s",
      }),
    );
    expect(session.execStreaming.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(use).not.toHaveBeenCalled();
  });

  it("leaves a bridge that listens running past the limit of its start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const done = Promise.withResolvers<Result<string, { message: string }>>();
    const use = vi.fn(() => done.promise);

    const running = withEgressBridge(
      sessionWith({ bridge: { says: "\u0001" } }),
      { egress: stubContainerEgress(), signal: undefined, unavailable },
      use,
    );
    await vi.waitFor(() => expect(use).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(60_000);
    done.resolve(ok("used"));

    expect((await running)._unsafeUnwrap()).toBe("used");
  });

  it("reports an exec that does not start", async () => {
    const session = mock<SandboxSession>();
    session.execStreaming.mockRejectedValue(new Error("exec create failed"));

    const ran = await withEgressBridge(
      session,
      { egress: stubContainerEgress(), signal: undefined, unavailable },
      async () => ok("used"),
    );

    expect(ran._unsafeUnwrapErr().message).toBe(
      "the session's egress bridge did not start: exec create failed",
    );
  });

  it("aborts what runs when the bridge dies, and fails whatever it came to", async () => {
    const dies = Promise.withResolvers<void>();
    let aborted = false;

    const ran = await withEgressBridge(
      sessionWith({ bridge: { says: "\u0001", dies: dies.promise } }),
      { egress: stubContainerEgress(), signal: undefined, unavailable },
      (signal) =>
        new Promise<Result<string, { message: string }>>((resolve) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            resolve(ok("used"));
          });
          dies.resolve();
        }),
    );

    expect(aborted).toBe(true);
    expect(ran._unsafeUnwrapErr().message).toBe("the session's egress bridge ended");
  });

  it("hands the caller's abort on, and leaves its outcome alone", async () => {
    const controller = new AbortController();

    const ran = await withEgressBridge(
      sessionWith({ bridge: { says: "\u0001" } }),
      { egress: stubContainerEgress(), signal: controller.signal, unavailable },
      async (signal) => {
        controller.abort();
        return ok(signal?.aborted);
      },
    );

    expect(ran._unsafeUnwrap()).toBe(true);
  });

  it("starts no bridge without the proxy", async () => {
    const session = sessionWith({ bridge: { says: "" } });
    const { signal } = new AbortController();

    const ran = await withEgressBridge(
      session,
      { egress: undefined, signal, unavailable },
      async (given) => ok(given === signal),
    );

    expect(ran._unsafeUnwrap()).toBe(true);
    expect(session.execStreaming).not.toHaveBeenCalled();
  });
});
