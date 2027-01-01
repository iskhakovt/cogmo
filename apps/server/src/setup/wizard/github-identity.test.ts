import * as p from "@clack/prompts";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGNING_KEY_TYPES } from "../../secrets/ssh-keygen.js";
import { expectDefined, runClackValidate } from "../../test/assertions.js";
import { buildWizardDeps, FAKE_TX, resetClackPrompts } from "../../test/wizard.js";
import { stepConfigureGitHubIdentity } from "./github-identity.js";

vi.mock("@clack/prompts", async () =>
  (await import("../../test/clack-prompts-mock.js")).clackPromptsMock(),
);

const { validateGitHubPatSpy } = vi.hoisted(() => ({
  validateGitHubPatSpy: vi.fn(),
}));

vi.mock("../validate.js", () => ({
  validateGitHubPat: validateGitHubPatSpy,
}));

vi.mock("../../secrets/ssh-keygen.js", async (original) => ({
  ...(await original<typeof import("../../secrets/ssh-keygen.js")>()),
  generateSshKeyPair: vi.fn((type: string) => ({
    privateKey: `fake-private-${type}`,
    publicKey: `fake-public-${type}`,
    fingerprint: "SHA256:fake-fingerprint",
  })),
}));

const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
afterAll(() => stdout.mockRestore());

beforeEach(() => {
  vi.clearAllMocks();
  resetClackPrompts();
  validateGitHubPatSpy.mockReset();
});

describe("stepConfigureGitHubIdentity", () => {
  // resolveGitHubIdentity reads via secretsStore.getSecret; we stub by setting
  // the named secret key. gitHubIdentitySecretName("default") = "github_identity:default".
  const IDENTITY_KEY = "github_identity:default";

  it("skips entirely when no existing row AND user declines the optional prompt", async () => {
    const deps = buildWizardDeps();
    deps.secretsStore.getSecret.mockResolvedValue(undefined);
    vi.mocked(p.confirm).mockResolvedValueOnce(false);

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
  });

  it("keeps existing identity when 'keep' is selected", async () => {
    const deps = buildWizardDeps();
    const stored = {
      pat: "ghp_existing_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nbody\n-----END OPENSSH PRIVATE KEY-----",
      sshPublicKey: "ssh-ed25519 AAAA bot",
      login: "cogmo-bot",
      id: "1234",
    };
    deps.secretsStore.getSecret.mockResolvedValue(JSON.stringify(stored));
    vi.mocked(p.select).mockResolvedValueOnce("keep");

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
  });

  it("happy path: full provision — validates PAT, generates keypair, stores + marks validated", async () => {
    const deps = buildWizardDeps();
    deps.secretsStore.getSecret.mockResolvedValue(undefined);
    vi.mocked(p.confirm).mockResolvedValueOnce(true); // proceed with provision
    vi.mocked(p.password).mockResolvedValueOnce("ghp_new_pat_long_enough_to_pass_22");
    validateGitHubPatSpy.mockResolvedValueOnce({
      valid: true,
      meta: { login: "cogmo-bot", id: "1234" },
    });
    vi.mocked(p.select).mockResolvedValueOnce("ecdsa-p521");
    vi.mocked(p.confirm).mockResolvedValueOnce(true); // SSH key installed confirm

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).toHaveBeenCalledWith(
      FAKE_TX,
      expect.objectContaining({
        name: IDENTITY_KEY,
        plaintext: expect.stringContaining("fake-private-ecdsa-p521"),
      }),
    );
    expect(deps.secretsStore.markValidated).toHaveBeenCalledWith(FAKE_TX, IDENTITY_KEY);
    const asked = vi.mocked(p.select).mock.calls[0]?.[0];
    expect(asked?.options.map((o) => o.value)).toEqual([...SIGNING_KEY_TYPES]);
    expect(asked?.initialValue).toBe("ecdsa-p384");
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining("\nfake-public-ecdsa-p521\n"));
  });

  describe("'replace_key'", () => {
    const stored = {
      pat: "ghp_existing_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      sshPrivateKey: "old-private",
      sshPublicKey: "ssh-ed25519 AAAA bot",
      login: "cogmo-bot",
      id: "1234",
    };

    function replacing(type: string, installed: boolean) {
      const deps = buildWizardDeps();
      deps.secretsStore.getSecret.mockResolvedValue(JSON.stringify(stored));
      vi.mocked(p.select).mockResolvedValueOnce("replace_key").mockResolvedValueOnce(type);
      vi.mocked(p.confirm).mockResolvedValueOnce(installed);
      return deps;
    }

    it("replaces the key and keeps the stored PAT, asking for none", async () => {
      const deps = replacing("rsa-4096", true);

      await stepConfigureGitHubIdentity(deps);

      expect(p.password).not.toHaveBeenCalled();
      const put = expectDefined(deps.secretsStore.putSecret.mock.calls[0]?.[1], "the stored row");
      expect(JSON.parse(put.plaintext)).toEqual({
        ...stored,
        sshPrivateKey: "fake-private-rsa-4096",
        sshPublicKey: "fake-public-rsa-4096",
      });
      expect(deps.secretsStore.markValidated).not.toHaveBeenCalled();
      expect(p.log.warn).not.toHaveBeenCalled();
    });

    it("keeps the stored key until the new one is installed", async () => {
      const deps = replacing("ecdsa-p384", false);

      await stepConfigureGitHubIdentity(deps);

      expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
    });

    it("warns that GitHub shows the hybrid's commits as unverified", async () => {
      const deps = replacing("mldsa44-ed25519", true);

      await stepConfigureGitHubIdentity(deps);

      expect(p.log.warn).toHaveBeenCalledWith(expect.stringMatching(/unverified/));
      // GitHub takes no such key, so the question is not whether it is installed.
      const question = vi.mocked(p.confirm).mock.calls[0]?.[0].message;
      expect(question).toMatch(/unverified/);
      expect(question).not.toMatch(/installed/i);
      expect(deps.secretsStore.putSecret).toHaveBeenCalled();
    });
  });

  it("asks for no installation of a new hybrid key, which GitHub refuses", async () => {
    const deps = buildWizardDeps();
    deps.secretsStore.getSecret.mockResolvedValue(undefined);
    vi.mocked(p.confirm).mockResolvedValueOnce(true);
    vi.mocked(p.password).mockResolvedValueOnce("ghp_new_pat_long_enough_to_pass_22");
    validateGitHubPatSpy.mockResolvedValueOnce({
      valid: true,
      meta: { login: "cogmo-bot", id: "1234" },
    });
    vi.mocked(p.select).mockResolvedValueOnce("mldsa44-ed25519");

    await stepConfigureGitHubIdentity(deps);

    expect(p.confirm).toHaveBeenCalledTimes(1);
    expect(deps.secretsStore.putSecret).toHaveBeenCalled();
  });

  it("bails when validateGitHubPat fails — no rows written", async () => {
    const deps = buildWizardDeps();
    deps.secretsStore.getSecret.mockResolvedValue(undefined);
    vi.mocked(p.confirm).mockResolvedValueOnce(true);
    vi.mocked(p.password).mockResolvedValueOnce("ghp_bad_pat_long_enough_to_pass_22");
    validateGitHubPatSpy.mockResolvedValueOnce({ valid: false, error: "401" });

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
  });

  it("bails when validator returns valid but login/id are missing", async () => {
    const deps = buildWizardDeps();
    deps.secretsStore.getSecret.mockResolvedValue(undefined);
    vi.mocked(p.confirm).mockResolvedValueOnce(true);
    vi.mocked(p.password).mockResolvedValueOnce("ghp_pat_long_enough_to_pass_22");
    validateGitHubPatSpy.mockResolvedValueOnce({ valid: true, meta: {} });

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
  });

  it("'replace' rotates the PAT but reuses the stored signing key", async () => {
    const deps = buildWizardDeps();
    const stored = {
      pat: "ghp_existing_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nbody\n-----END OPENSSH PRIVATE KEY-----",
      sshPublicKey: "ssh-ed25519 AAAA bot",
      login: "cogmo-bot",
      id: "1234",
    };
    deps.secretsStore.getSecret.mockResolvedValue(JSON.stringify(stored));
    vi.mocked(p.select).mockResolvedValueOnce("replace");
    vi.mocked(p.password).mockResolvedValueOnce("ghp_new_pat_long_enough_to_pass_22");
    validateGitHubPatSpy.mockResolvedValueOnce({
      valid: true,
      meta: { login: "cogmo-bot", id: "1234" },
    });

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).toHaveBeenCalledWith(
      FAKE_TX,
      expect.objectContaining({ name: IDENTITY_KEY }),
    );
    expect(deps.secretsStore.markValidated).toHaveBeenCalledWith(FAKE_TX, IDENTITY_KEY);
  });

  it("'replace' refuses to swap a PAT for a different login (signature mismatch)", async () => {
    const deps = buildWizardDeps();
    const stored = {
      pat: "ghp_existing_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nbody\n-----END OPENSSH PRIVATE KEY-----",
      sshPublicKey: "ssh-ed25519 AAAA bot",
      login: "cogmo-bot",
      id: "1234",
    };
    deps.secretsStore.getSecret.mockResolvedValue(JSON.stringify(stored));
    vi.mocked(p.select).mockResolvedValueOnce("replace");
    vi.mocked(p.password).mockResolvedValueOnce("ghp_new_pat_long_enough_to_pass_22");
    validateGitHubPatSpy.mockResolvedValueOnce({
      valid: true,
      meta: { login: "different-account", id: "9999" },
    });

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
  });

  it("'regenerate' falls through to full provision", async () => {
    const deps = buildWizardDeps();
    const stored = {
      pat: "ghp_existing_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nbody\n-----END OPENSSH PRIVATE KEY-----",
      sshPublicKey: "ssh-ed25519 AAAA bot",
      login: "cogmo-bot",
      id: "1234",
    };
    deps.secretsStore.getSecret.mockResolvedValue(JSON.stringify(stored));
    vi.mocked(p.select).mockResolvedValueOnce("regenerate");
    vi.mocked(p.password).mockResolvedValueOnce("ghp_new_pat_long_enough_to_pass_22");
    validateGitHubPatSpy.mockResolvedValueOnce({
      valid: true,
      meta: { login: "cogmo-bot", id: "1234" },
    });
    vi.mocked(p.select).mockResolvedValueOnce("ecdsa-p384");
    vi.mocked(p.confirm).mockResolvedValueOnce(true); // SSH installed

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).toHaveBeenCalled();
    expect(deps.secretsStore.markValidated).toHaveBeenCalled();
  });

  it("malformed stored JSON: confirms before overwriting", async () => {
    const deps = buildWizardDeps();
    deps.secretsStore.getSecret.mockResolvedValue("{not json"); // resolveGitHubIdentity → malformed_json
    vi.mocked(p.confirm).mockResolvedValueOnce(false); // decline overwrite

    await stepConfigureGitHubIdentity(deps);

    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
    expect(vi.mocked(p.log.warn)).toHaveBeenCalledWith(
      expect.stringMatching(/could not be parsed/),
    );
  });

  it("PAT validator rejects short strings", async () => {
    const deps = buildWizardDeps();
    deps.secretsStore.getSecret.mockResolvedValue(undefined);
    vi.mocked(p.confirm).mockResolvedValueOnce(true);
    vi.mocked(p.password).mockResolvedValueOnce("ghp_pat_long_enough_to_pass_22");
    validateGitHubPatSpy.mockResolvedValueOnce({
      valid: true,
      meta: { login: "u", id: "1" },
    });
    vi.mocked(p.select).mockResolvedValueOnce("ecdsa-p384");
    vi.mocked(p.confirm).mockResolvedValueOnce(true);

    await stepConfigureGitHubIdentity(deps);

    const passCall = vi.mocked(p.password).mock.calls[0]?.[0];
    expect(runClackValidate(passCall?.validate, "")).toMatch(/too short/);
    expect(runClackValidate(passCall?.validate, "ghp_x")).toMatch(/too short/);
    expect(runClackValidate(passCall?.validate, "ghp_long_enough_pat_value")).toBeUndefined();
  });
});
