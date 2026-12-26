import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectDefined } from "../../test/assertions.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { ContainerEgress } from "./container-egress.js";
import { IssuedSecrets } from "./issued-secrets.js";
import { probeEgressProxy } from "./probe.js";
import { type ProxiedCtxHttpOptions, proxiedCtxHttp } from "./proxied-ctx-http.js";
import { createRunEgress } from "./run-egress.js";

vi.mock("./proxied-ctx-http.js", () => ({ proxiedCtxHttp: vi.fn(() => ({ send: vi.fn() })) }));
vi.mock("./probe.js", async (original) => ({
  ...(await original<typeof import("./probe.js")>()),
  probeEgressProxy: vi.fn(),
}));

const RUN = "0190a5f0-0000-7000-8000-000000000001";

afterEach(() => {
  vi.mocked(probeEgressProxy).mockReset();
});

describe("createRunEgress", () => {
  it("opens a run's way out under its own credential, and closes it with the run", () => {
    const issued = new IssuedSecrets();
    const egress = createRunEgress({
      socketPath: "/run/x/proxy.sock",
      credentialKey: new Uint8Array(32),
      containers: mock<ContainerEgress>(),
      unavailableSecrets: async () => [],
      registerSessions: mock<SkillEgressStore>(),
      listenerId: async () => null,
      issued,
    });
    const session = egress.open(RUN);
    session.secretIssued("s3cret");
    const [options] = vi.mocked(proxiedCtxHttp).mock.calls.at(-1) ?? [];

    expect(options).toMatchObject<Partial<ProxiedCtxHttpOptions>>({
      socketPath: "/run/x/proxy.sock",
      credential: expect.stringContaining(`run.${RUN}.`),
    });
    expect(options?.signal.aborted).toBe(false);
    expect(issued.redact(RUN, "/s3cret")).toBe("/{{raw}}");

    session.close();
    expect(options?.signal.aborted).toBe(true);
    expect(issued.redact(RUN, "/s3cret")).toBe("");
    expect(() => session.secretIssued("late")).toThrow("not open");
  });

  it("masks the credential its requests carry", () => {
    const { mask } = createRunEgress({
      socketPath: "/run/x/proxy.sock",
      credentialKey: new Uint8Array(32),
      containers: mock<ContainerEgress>(),
      unavailableSecrets: async () => [],
      registerSessions: mock<SkillEgressStore>(),
      listenerId: async () => null,
      issued: new IssuedSecrets(),
    }).open(RUN);
    const [options] = expectDefined(vi.mocked(proxiedCtxHttp).mock.lastCall, "its client");

    expect(options.credential).toContain(RUN);
    expect(mask.text(`as ${options.credential}.`)).toBe("as [egress credential].");
  });

  it("asks the proxy itself whether it is up", async () => {
    vi.mocked(probeEgressProxy).mockResolvedValue(true);
    const egress = createRunEgress({
      socketPath: "/run/x/proxy.sock",
      credentialKey: new Uint8Array(32),
      containers: mock<ContainerEgress>(),
      unavailableSecrets: async () => [],
      registerSessions: mock<SkillEgressStore>(),
      listenerId: async () => null,
      issued: new IssuedSecrets(),
    });

    expect(await egress.healthy()).toBe(true);
    expect(probeEgressProxy).toHaveBeenCalledWith("/run/x/proxy.sock", 2_000);
  });
});
