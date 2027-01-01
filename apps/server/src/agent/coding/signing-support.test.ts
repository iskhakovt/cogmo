import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { GitHubIdentity } from "../../secrets/github.js";
import { assertKind } from "../../test/assertions.js";
import {
  FIXTURE_IDENTITY,
  fakeExecHandle,
  HYBRID_IDENTITY,
  identitySecrets,
} from "../../test/coding-fixtures.js";
import { checkSigningSupport } from "./signing-support.js";
import type { CodingStore } from "./store/index.js";

const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const REPO = { identityName: "default" };

function check(identity: GitHubIdentity, exitCode: number, opts: { identityName?: string } = {}) {
  const exec = vi.fn(async (_cmd: ReadonlyArray<string>) => fakeExecHandle({ exitCode }));
  const result = checkSigningSupport(
    { runInTx, store: mock<CodingStore>(), secretsStore: identitySecrets(identity) },
    { ...REPO, ...opts },
    { execStreaming: exec },
    new AbortController().signal,
  );
  return { exec, result };
}

describe("checkSigningSupport", () => {
  it("names the key type and the OpenSSH version when the image cannot read the hybrid key", async () => {
    const { result } = check(HYBRID_IDENTITY, 255);

    const failed = (await result)._unsafeUnwrapErr();
    assertKind(failed, "errored");
    expect(failed.failure.reason).toBe("credentials_unavailable");
    expect(failed.failure.detail).toMatch(/ssh-mldsa44-ed25519.*OpenSSH 10\.6/);
  });

  it("passes an image that reads the hybrid key, giving it the public key alone", async () => {
    const { exec, result } = check(HYBRID_IDENTITY, 0);

    expect((await result).isOk()).toBe(true);
    const argv = exec.mock.calls[0]?.[0] ?? [];
    expect(argv.at(-1)).toBe(HYBRID_IDENTITY.sshPublicKey);
    expect(argv.join(" ")).not.toContain("PRIVATE KEY");
  });

  it.each(["ssh-ed25519", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"])(
    "asks the image nothing about a %s key",
    async (name) => {
      const { exec, result } = check({ ...FIXTURE_IDENTITY, sshPublicKey: `${name} AAAA c` }, 255);

      expect((await result).isOk()).toBe(true);
      expect(exec).not.toHaveBeenCalled();
    },
  );

  it("leaves a missing identity to verify's credentials gate", async () => {
    const { exec, result } = check(HYBRID_IDENTITY, 255, { identityName: "absent" });

    expect((await result).isOk()).toBe(true);
    expect(exec).not.toHaveBeenCalled();
  });
});
