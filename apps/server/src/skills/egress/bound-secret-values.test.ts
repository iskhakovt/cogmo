import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { mcpServer, mockMcpStore } from "../../test/factories.js";
import { boundSecretValues } from "./bound-secret-values.js";
import type { EgressSubject } from "./credential.js";
import type { EgressAdmission } from "./policy.js";

const FAKE_TX = { __mockTx: true } as never;
const runInTx: Transactor = (cb) => cb(FAKE_TX);
const subject = { class: "run", runId: "0190a5f0-0000-7000-8000-000000000001" } as const;
const binding = { destination: "https://api.test/*", location: "query", query: "k" } as const;
const getSecret = vi.fn<SecretsStore["getSecret"]>();
const mcpStore = mockMcpStore();
const admit = vi.fn<(subject: EgressSubject) => Promise<EgressAdmission>>();

const values = (names: string[]) =>
  boundSecretValues({ runInTx, secretsStore: { getSecret }, mcpStore, admit }, subject, names);

beforeEach(() => {
  mcpStore.listServers.mockResolvedValue([]);
  getSecret.mockImplementation(async (_tx, name) => (name === "unset" ? undefined : `v-${name}`));
  admit.mockResolvedValue({
    kind: "admitted",
    subject,
    allow: ["api.test"],
    limits: "run",
    shadow: false,
    bound: ["a", "b", "unset", "egress-ca/1"].map((name) => ({ name, binding })),
  });
});

describe("boundSecretValues", () => {
  it("answers with the secrets asked for that the skill binds", async () => {
    expect(await values(["a", "unset", "raw"])).toEqual(new Map([["a", "v-a"]]));
  });

  it("leaves out one that cannot be read", async () => {
    getSecret.mockImplementation(async (_tx, name) => {
      if (name === "a") throw new Error("cannot decrypt");
      return "v";
    });

    expect(await values(["a", "b"])).toEqual(new Map([["b", "v"]]));
  });

  it("never answers with Cogmo's own", async () => {
    expect(await values(["egress-ca/1"])).toEqual(new Map());
    expect(getSecret).not.toHaveBeenCalled();
  });

  it("never answers with a private tool server's, though the skill binds it", async () => {
    const headers = { Authorization: { kind: "secret", name: "a" } } as const;
    const config = { transport: "http", url: "https://mail.example/mcp", headers } as const;

    mcpStore.listServers.mockResolvedValue([mcpServer({ config, private: false })]);
    expect(await values(["a", "b"])).toEqual(
      new Map([
        ["a", "v-a"],
        ["b", "v-b"],
      ]),
    );

    mcpStore.listServers.mockResolvedValue([mcpServer({ config, private: true })]);
    expect(await values(["a", "b"])).toEqual(new Map([["b", "v-b"]]));
  });

  it("answers nothing for a run that ended while they were read", async () => {
    getSecret.mockImplementation(async () => {
      admit.mockResolvedValue({ kind: "revoked", subject });
      return "v";
    });

    expect(await values(["a"])).toBeNull();
  });
});
