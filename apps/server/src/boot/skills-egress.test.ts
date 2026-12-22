import { mkdir, rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SandboxClient } from "../sandbox/index.js";
import { BootCheckError } from "./checks.js";
import { bootstrapSkillRunner } from "./skills.js";
import type { CoreDeps } from "./stages.js";

/** `env` reads them when the module loads, so they are set first. */
const root = vi.hoisted(() => {
  const path = `/tmp/cogmo-boot-egress-${process.pid}`;
  process.env.COGMO_SKILLS_PATH = `${path}/skills`;
  process.env.COGMO_SKILLS_EGRESS_DIR = `${path}/egress`;
  process.env.SANDBOX_PROXY_SOCKET_DIR = `${path}/${"d".repeat(44)}`;
  return path;
});

beforeAll(() => mkdir(root, { mode: 0o700 }));

afterAll(() => rm(root, { recursive: true, force: true }));

const boot = (sandboxes: { invoke: SandboxClient | null; register: SandboxClient | null }) =>
  bootstrapSkillRunner(mock<CoreDeps>(), sandboxes, { reapWasmChildren: false });

describe("bootstrapSkillRunner with the egress proxy on", () => {
  it.each([
    ["invoke", { invoke: mock<SandboxClient>(), register: null }],
    ["register", { invoke: null, register: mock<SandboxClient>() }],
  ])("refuses a socket directory too long for a session's socket (%s)", async (_name, boxes) => {
    await expect(boot(boxes)).rejects.toThrow(BootCheckError);
  });

  it("takes it where no session is ever created", async () => {
    expect((await boot({ invoke: null, register: null })).egress).not.toBeNull();
  });
});
