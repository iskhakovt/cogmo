import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SecretsStore } from "../../secrets/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { SkillEgressStore } from "../store/egress.js";
import { type ContainerEgress, createContainerEgress } from "./container-egress.js";
import { mintEgressCredential, proxyUrl } from "./credential.js";

const RUN = "0190a5f0-0000-7000-8000-000000000001";
const KEY = new Uint8Array(32).fill(1);

let dir: string;
let store: ReturnType<typeof mock<SkillEgressStore>>;
let egress: ContainerEgress;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogmo-container-egress-"));
  store = mock<SkillEgressStore>();
  store.listTrustedCas.mockResolvedValue([]);
  store.getActiveCa.mockResolvedValue(null);
  const secretsStore = mock<SecretsStore>();
  secretsStore.getSecret.mockResolvedValue(JSON.stringify({ key: "the-key", cert: "the-cert" }));
  egress = createContainerEgress({
    socketPath: join(dir, "proxy.sock"),
    credentialKey: KEY,
    store,
    bundle: { runInTx: fakeRunInTx, secretsStore, dir: join(dir, "egress-ca") },
  });
});

afterEach(() => rm(dir, { recursive: true, force: true }));

describe("createContainerEgress", () => {
  it("gives a session the proxy's socket, the bundle and the variables that name it", async () => {
    store.listTrustedCas.mockResolvedValue([{ generation: 4, secretName: "s", status: "active" }]);

    const session = (await egress.session())._unsafeUnwrap();

    expect(session).toEqual({
      egressSocket: {
        targetPath: join(dir, "proxy.sock"),
        caBundlePath: expect.stringMatching(/\.pem$/),
      },
      env: {
        SSL_CERT_FILE: "/run/cogmo/egress-ca.pem",
        REQUESTS_CA_BUNDLE: "/run/cogmo/egress-ca.pem",
      },
      caGeneration: 4,
    });
    expect(dirname(session.egressSocket.caBundlePath)).toBe(join(dir, "egress-ca"));
  });

  it("gives a session nothing before a proxy minted a CA", async () => {
    expect((await egress.session())._unsafeUnwrapErr()).toEqual({ kind: "no_active_ca" });
    expect(await egress.activeCaGeneration()).toBeNull();
  });

  it("reads the active generation afresh", async () => {
    store.getActiveCa.mockResolvedValueOnce({ generation: 4, secretName: "s" });
    expect(await egress.activeCaGeneration()).toBe(4);
    store.getActiveCa.mockResolvedValueOnce({ generation: 5, secretName: "s" });
    expect(await egress.activeCaGeneration()).toBe(5);
  });

  it("names the bridge, with the subject's credential, in both spellings", () => {
    const subject = { class: "populate", runId: RUN } as const;
    const url = proxyUrl(mintEgressCredential(KEY, subject), 3128);

    expect(egress.grant(subject).proxyEnv).toEqual({
      HTTPS_PROXY: url,
      https_proxy: url,
      HTTP_PROXY: url,
      http_proxy: url,
    });
  });

  it("masks the password of the proxy URL it hands out", () => {
    const { proxyEnv, mask } = egress.grant({ class: "run", runId: RUN });
    const { password } = new URL(expectDefined(proxyEnv.HTTPS_PROXY, "the proxy's URL"));

    expect(password).not.toBe("");
    expect(mask.text(`as ${password}.`)).toBe("as [egress credential].");
  });

  it("is unhealthy with nothing on the socket", async () => {
    expect(await egress.healthy()).toBe(false);
  });
});
