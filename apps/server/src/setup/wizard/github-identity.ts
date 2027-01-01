/**
 * Wizard step: the GitHub identity the coding pipeline pushes and signs as —
 * a PAT plus a locally generated SSH signing key.
 */

import * as p from "@clack/prompts";
import { match } from "ts-pattern";
import {
  DEFAULT_GITHUB_IDENTITY_NAME,
  type GitHubIdentity,
  gitHubIdentitySecretName,
  resolveGitHubIdentity,
  serializeGitHubIdentity,
} from "../../secrets/github.js";
import {
  DEFAULT_SIGNING_KEY_TYPE,
  generateSshKeyPair,
  type SigningKeyType,
  type SshKeyPair,
  signingKeyNotice,
} from "../../secrets/ssh-keygen.js";
import { validateGitHubPat } from "../validate.js";
import { cancelGuard, storeSecret, type WizardDeps } from "./step.js";

const SIGNING_KEY_OPTIONS: Array<{ value: SigningKeyType; label: string; hint?: string }> = [
  { value: "ecdsa-p384", label: "ECDSA P-384", hint: "recommended" },
  { value: "ecdsa-p521", label: "ECDSA P-521" },
  { value: "rsa-4096", label: "RSA-4096" },
  {
    value: "mldsa44-ed25519",
    label: "ML-DSA-44 + Ed25519 (post-quantum hybrid)",
    hint: "unverified on GitHub until it accepts the type",
  },
];

export async function stepConfigureGitHubIdentity(deps: WizardDeps): Promise<void> {
  const existing = await deps.runInTx((tx) =>
    resolveGitHubIdentity(tx, deps.secretsStore, DEFAULT_GITHUB_IDENTITY_NAME),
  );

  if (existing.isOk()) {
    const ident = existing.value;
    const action = await p.select({
      message: `GitHub identity '${DEFAULT_GITHUB_IDENTITY_NAME}' is already configured. What would you like to do?`,
      options: [
        { value: "keep", label: "Keep current configuration" },
        { value: "replace", label: "Replace PAT (re-uses existing signing key)" },
        {
          value: "replace_key",
          label: "Replace the signing key (keeps the stored PAT)",
        },
        { value: "regenerate", label: "Replace PAT and generate a new signing key" },
      ],
    });
    const done = await match(cancelGuard(action))
      .with("keep", async () => true)
      .with("replace", async () => {
        await collectAndStorePat(deps, ident);
        return true;
      })
      .with("replace_key", async () => {
        await replaceSigningKey(deps, ident);
        return true;
      })
      // On to the full re-provision below.
      .with("regenerate", async () => false)
      .exhaustive();
    if (done) return;
  } else if (existing.error.code !== "missing") {
    // Stored identity exists but doesn't parse — most likely a hand-edited
    // secrets row. Confirm before overwriting; the operator may want to
    // bail out and inspect the row first rather than letting the wizard
    // silently replace it with a fresh PAT + keypair.
    p.log.warn(`Existing GitHub identity could not be parsed (${existing.error.code}).`);
    const proceed = await p.confirm({
      message: "Replace it with a fresh PAT + signing keypair?",
      initialValue: false,
    });
    if (!cancelGuard(proceed)) return;
  } else {
    const proceed = await p.confirm({
      message: "Configure a GitHub identity for the coding-delegation pipeline? (optional)",
      initialValue: false,
    });
    if (!cancelGuard(proceed)) return;
  }

  p.note(
    [
      "1. Create a fine-grained PAT at https://github.com/settings/personal-access-tokens/new",
      "2. Resource owner: pick the bot account or org that should author PRs.",
      "3. Repository access: select the repos you'll register with `/repo add`.",
      "4. Permissions: Contents (Read & write), Pull requests (Read & write), Metadata (Read).",
    ].join("\n"),
    "Where to get a GitHub PAT",
  );

  const pat = cancelGuard(
    await p.password({
      message: "Paste your GitHub PAT:",
      validate: (v) => {
        if (!v || v.length < 20) return "PAT looks too short";
        return undefined;
      },
    }),
  );

  const s = p.spinner();
  s.start("Validating GitHub PAT...");
  const result = await validateGitHubPat(pat);
  if (!result.valid) {
    s.stop(`Validation failed: ${result.error ?? "unknown error"}`);
    p.log.warn("Skipping GitHub identity. Re-run `cogmo setup` to try again.");
    return;
  }
  // login + id come from `GET /user`; both are required by the schema.
  // `validateGitHubPat` already short-circuits with `valid:false` when
  // either is absent, so by here we trust them.
  const login = result.meta?.login ?? "";
  const userId = result.meta?.id ?? "";
  if (!login || !userId) {
    s.stop("Validation succeeded but `login`/`id` were missing — aborting.");
    return;
  }
  s.stop(`PAT validated as @${login} (id ${userId}).`);

  const { keys, notice } = await generateSigningKey(login);

  const identity: GitHubIdentity = {
    pat,
    sshPrivateKey: keys.privateKey,
    sshPublicKey: keys.publicKey,
    login,
    id: userId,
  };
  await storeIdentity(deps, identity, true);

  showPublicKey(keys, notice);

  if (notice === null) {
    cancelGuard(
      await p.confirm({
        message: "Press Enter once you've installed the signing key on github.com.",
        initialValue: true,
      }),
    );
  }

  p.log.success(`GitHub identity '${DEFAULT_GITHUB_IDENTITY_NAME}' stored.`);
}

/** Asks for the type and generates a key of it; `notice` is the type's {@link signingKeyNotice}. */
async function generateSigningKey(
  login: string,
): Promise<{ keys: SshKeyPair; notice: string | null }> {
  const type = cancelGuard(
    await p.select({
      message: "Which type of key should sign the commits?",
      options: SIGNING_KEY_OPTIONS,
      initialValue: DEFAULT_SIGNING_KEY_TYPE,
    }),
  );
  const notice = signingKeyNotice(type);
  if (notice !== null) p.log.warn(notice);
  return { keys: generateSshKeyPair(type, `cogmo-bot@${login}`), notice };
}

function showPublicKey(keys: SshKeyPair, notice: string | null): void {
  p.note(
    [
      notice === null
        ? "Add the public key below as a *signing key* (not authentication) on the bot account:"
        : "Keep the public key below. Once GitHub accepts its type, add it as a *signing key* on the bot account:",
      "  https://github.com/settings/ssh/new",
      "",
      `Fingerprint: ${keys.fingerprint}`,
    ].join("\n"),
    notice === null ? "Install the SSH signing key" : "The SSH signing key",
  );
  // Outside the box, whose wrapping would put its border inside a long key.
  process.stdout.write(`\n${keys.publicKey}\n\n`);
}

/** The stored key stays in use until the operator confirms the new one. */
async function replaceSigningKey(deps: WizardDeps, existing: GitHubIdentity): Promise<void> {
  const { keys, notice } = await generateSigningKey(existing.login);
  showPublicKey(keys, notice);
  const confirmed = cancelGuard(
    await p.confirm({
      message:
        notice === null
          ? "Installed on github.com? Cogmo signs with the new key from here on."
          : "Sign with the new key from here on, with commits unverified on GitHub?",
      initialValue: true,
    }),
  );
  if (!confirmed) {
    p.log.warn("Keeping the previous signing key.");
    return;
  }
  await storeIdentity(
    deps,
    { ...existing, sshPrivateKey: keys.privateKey, sshPublicKey: keys.publicKey },
    false,
  );
  p.log.success("Signing key replaced. The PAT is unchanged.");
}

async function collectAndStorePat(deps: WizardDeps, existing: GitHubIdentity): Promise<void> {
  const pat = cancelGuard(
    await p.password({
      message: "Paste the new GitHub PAT:",
      validate: (v) => {
        if (!v || v.length < 20) return "PAT looks too short";
        return undefined;
      },
    }),
  );

  const s = p.spinner();
  s.start("Validating GitHub PAT...");
  const result = await validateGitHubPat(pat);
  if (!result.valid) {
    s.stop(`Validation failed: ${result.error ?? "unknown error"}`);
    p.log.warn("Keeping the previous PAT.");
    return;
  }
  const login = result.meta?.login ?? "";
  const userId = result.meta?.id ?? "";
  if (!login || !userId) {
    s.stop("Validation succeeded but `login`/`id` were missing — keeping the previous PAT.");
    return;
  }
  // Reject a PAT that authenticates as a different account — the existing
  // signing key wouldn't match, so commit signatures would show "Unverified"
  // on github.com. The operator should replace both instead.
  if (existing.login !== login) {
    s.stop(
      `New PAT authenticates as @${login}, but the stored signing key is for @${existing.login}. Choose "Replace PAT and generate a new signing key" to rotate both together.`,
    );
    return;
  }
  s.stop(`PAT validated as @${login}.`);

  const identity: GitHubIdentity = {
    pat,
    sshPrivateKey: existing.sshPrivateKey,
    sshPublicKey: existing.sshPublicKey,
    login,
    id: userId,
  };
  await storeIdentity(deps, identity, true);
  p.log.success("GitHub PAT rotated.");
}

/** Store the default identity; `patValidated` when `GET /user` just accepted its PAT, else its validation mark is cleared. */
async function storeIdentity(
  deps: WizardDeps,
  identity: GitHubIdentity,
  patValidated: boolean,
): Promise<void> {
  await storeSecret(
    deps,
    {
      name: gitHubIdentitySecretName(DEFAULT_GITHUB_IDENTITY_NAME),
      plaintext: serializeGitHubIdentity(identity),
      description: `GitHub identity (@${identity.login})`,
    },
    patValidated,
  );
}
