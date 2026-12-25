import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { generateCACertificate } from "mockttp";
import { err, ok } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SecretsStore } from "../../secrets/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import {
  codingRepoRow,
  codingTaskRow,
  FIXTURE_IDENTITY,
  FIXTURE_TASK_ID,
  identitySecrets,
} from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { fetchTaskTip } from "./fetch-task-tip.js";
import type { CodingStore } from "./store/index.js";

const execFileP = promisify(execFile);
const LIVE = new AbortController().signal;
const REF = `refs/cogmo-draft/${FIXTURE_TASK_ID}`;

let dir: string;
let remote: string;
let skillsRepoPath: string;
let servers: Server[] = [];

async function git(repo: string, ...args: string[]): Promise<string> {
  const identity = ["-c", "user.name=test", "-c", "user.email=test@cogmo"];
  const { stdout } = await execFileP("git", ["-C", repo, ...identity, ...args]);
  return stdout.trim();
}

/** A commit on the remote that only the task's branch holds. */
async function publish(message: string): Promise<string> {
  await git(remote, "checkout", "-q", "-B", `draft/${FIXTURE_TASK_ID}`, "main");
  await git(remote, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message);
  return git(remote, "rev-parse", "HEAD");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogmo-fetch-tip-"));
  remote = join(dir, "remote");
  skillsRepoPath = join(dir, "skills.git");
  await execFileP("git", ["init", "-q", "--initial-branch=main", remote]);
  await git(remote, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init");
  await execFileP("git", ["init", "-q", "--bare", skillsRepoPath]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  servers = [];
  await rm(dir, { recursive: true, force: true });
});

function fetchTip(
  sha: string | null,
  opts: { remoteUrl?: string; secretsStore?: SecretsStore; signal?: AbortSignal } = {},
) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(
    codingTaskRow({
      publishedCommit: sha === null ? null : { commitSha: sha, treeSha: "0".repeat(40) },
    }),
  );
  store.getRepoById.mockResolvedValue(codingRepoRow({ remoteUrl: opts.remoteUrl ?? remote }));
  return fetchTaskTip(
    {
      runInTx: fakeRunInTx,
      store,
      secretsStore: opts.secretsStore ?? identitySecrets(),
      skillsRepoPath,
    },
    { taskId: FIXTURE_TASK_ID },
    opts.signal ?? LIVE,
  );
}

interface HttpRemote {
  url: string;
  /** Its first request. */
  requested: Promise<void>;
  /** That request's connection, closed. */
  dropped: Promise<void>;
  /** Every `Authorization` it was sent. */
  authorized: string[];
}

/**
 * An HTTP remote, over TLS with `tls`: it answers a status, redirects to a
 * prefix, whose own requests get a 401, or never answers.
 */
async function httpRemote(
  answer: number | "never" | { redirect: string },
  opts: { tls?: true } = {},
): Promise<HttpRemote> {
  const requested = Promise.withResolvers<void>();
  const dropped = Promise.withResolvers<void>();
  const authorized: string[] = [];
  const listener: RequestListener = (req, res) => {
    if (req.headers.authorization !== undefined) authorized.push(req.headers.authorization);
    req.socket.once("close", () => dropped.resolve());
    requested.resolve();
    if (answer === "never") return;
    if (typeof answer === "number" || req.url?.startsWith(answer.redirect)) {
      const status = typeof answer === "number" ? answer : 401;
      res.writeHead(status, { "www-authenticate": "Basic" }).end();
    } else {
      res.writeHead(302, { location: `${answer.redirect}${req.url}` }).end();
    }
  };
  const server = opts.tls
    ? createTlsServer(await generateCACertificate({ subject: { commonName: "test" } }), listener)
    : createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = expectDefined(server.address(), "the address") as AddressInfo;
  return {
    url: `${opts.tls ? "https" : "http"}://127.0.0.1:${port}/o/library.git`,
    requested: requested.promise,
    dropped: dropped.promise,
    authorized,
  };
}

describe("fetchTaskTip", () => {
  it("keeps the published commit under the task's own ref, and adds no other", async () => {
    const sha = await publish("attempt");
    await git(remote, "tag", "v1", sha);

    expect(await fetchTip(sha)).toEqual(ok(sha));

    expect(await git(skillsRepoPath, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
      `${REF} ${sha}`,
    );
  });

  it("fetches the commit after its branch moved on", async () => {
    const sha = await publish("attempt");
    await git(remote, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "later");

    expect(await fetchTip(sha)).toEqual(ok(sha));
    expect(await git(skillsRepoPath, "rev-parse", REF)).toBe(sha);
  });

  it("returns a commit the ref already names while the remote is down", async () => {
    const sha = await publish("attempt");
    await fetchTip(sha);
    await rm(remote, { recursive: true });

    expect(await fetchTip(sha)).toEqual(ok(sha));
  });

  it("moves the ref to a commit published since", async () => {
    await fetchTip(await publish("first"));
    const second = await publish("second");

    expect(await fetchTip(second)).toEqual(ok(second));
    expect(await git(skillsRepoPath, "rev-parse", REF)).toBe(second);
  });

  it("reports a commit the remote does not have as unreachable, writing no ref", async () => {
    expect(await fetchTip("c".repeat(40))).toEqual(err({ kind: "unreachable" }));
    expect(await git(skillsRepoPath, "for-each-ref")).toBe("");
  });

  it("reports a commit git fetched but refused to keep as unreachable", async () => {
    const sha = await publish("attempt");
    const shallow = join(dir, "shallow");
    await execFileP("git", ["clone", "-q", "--depth=1", `file://${remote}`, shallow]);

    expect(await fetchTip(sha, { remoteUrl: shallow })).toEqual(err({ kind: "unreachable" }));
    expect(await git(skillsRepoPath, "for-each-ref")).toBe("");
  });

  it("reports credentials_unavailable with no GitHub identity", async () => {
    const opts = { remoteUrl: "https://git.example/o/r.git", secretsStore: mock<SecretsStore>() };

    expect(await fetchTip("c".repeat(40), opts)).toEqual(err({ kind: "credentials_unavailable" }));
  });

  it.each([
    [401, "auth_failed"],
    [403, "auth_failed"],
    [500, "unreachable"],
  ] as const)("reports a remote answering %i as %s", async (status, kind) => {
    const { url } = await httpRemote(status);

    expect(await fetchTip("c".repeat(40), { remoteUrl: url })).toEqual(err({ kind }));
  });

  describe("the PAT", () => {
    const basic = (user: string, password: string) =>
      `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
    const pat = basic("x-access-token", FIXTURE_IDENTITY.pat);
    const missing = "c".repeat(40);

    beforeEach(() => {
      vi.stubEnv("GIT_SSL_NO_VERIFY", "1");
      vi.stubEnv("GIT_CONFIG_COUNT", "1");
      vi.stubEnv("GIT_CONFIG_KEY_0", "credential.helper");
      vi.stubEnv("GIT_CONFIG_VALUE_0", "!echo username=host; echo password=host; :");
    });

    it("goes to an HTTPS remote, ahead of the host's credential helper", async () => {
      const { url, authorized } = await httpRemote(401, { tls: true });

      expect(await fetchTip(missing, { remoteUrl: url })).toEqual(err({ kind: "auth_failed" }));
      expect(new Set(authorized)).toEqual(new Set([pat]));
    });

    it("does not go to an HTTP remote", async () => {
      const { url, authorized } = await httpRemote(401);

      expect(await fetchTip(missing, { remoteUrl: url })).toEqual(err({ kind: "auth_failed" }));
      expect(new Set(authorized)).toEqual(new Set([basic("host", "host")]));
    });

    it("follows a redirect within the remote's origin, as for a renamed repository", async () => {
      const { url, authorized } = await httpRemote({ redirect: "/renamed" }, { tls: true });

      expect(await fetchTip(missing, { remoteUrl: url })).toEqual(err({ kind: "auth_failed" }));
      expect(new Set(authorized)).toEqual(new Set([pat]));
    });

    it.each([
      ["HTTP", {}],
      ["another HTTPS origin", { tls: true }],
    ] as const)("does not go along with a redirect to %s", async (_, opts) => {
      const other = await httpRemote(401, opts);
      const { url } = await httpRemote({ redirect: new URL(other.url).origin }, { tls: true });

      const fetched = await fetchTip(missing, { remoteUrl: url });

      expect(fetched.isErr()).toBe(true);
      await other.requested;
      expect(other.authorized).toEqual([]);
    });

    it("does not go along with a URL rewrite to HTTP", async () => {
      const other = await httpRemote(401);
      vi.stubEnv("GIT_CONFIG_COUNT", "2");
      vi.stubEnv("GIT_CONFIG_KEY_1", `url.${new URL(other.url).origin}/.insteadOf`);
      vi.stubEnv("GIT_CONFIG_VALUE_1", "https://git.example/");

      const fetched = await fetchTip(missing, { remoteUrl: "https://git.example/o/r.git" });

      expect(fetched.isErr()).toBe(true);
      await other.requested;
      expect(other.authorized).toEqual([]);
    });
  });

  it("ends a fetch that hangs to its cap as unreachable, its transport helper too", async () => {
    const { url, requested, dropped } = await httpRemote("never");
    const cap = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(cap.signal);

    const fetching = fetchTip("c".repeat(40), { remoteUrl: url });
    await requested;
    cap.abort(new DOMException("timed out", "TimeoutError"));

    expect(await fetching).toEqual(err({ kind: "unreachable" }));
    expect(timeout).toHaveBeenCalledWith(60_000);
    // The helper holds the connection for as long as it lives.
    await dropped;
  });

  it("throws the signal's reason once aborted", async () => {
    const { url, requested } = await httpRemote("never");
    const cancellation = new AbortController();
    const reason = new Error("cancelled");

    const fetching = fetchTip("c".repeat(40), { remoteUrl: url, signal: cancellation.signal });
    const settled = expect(fetching).rejects.toBe(reason);
    await requested;
    cancellation.abort(reason);

    await settled;
  });

  it("throws the reason of a signal already aborted for a commit it holds", async () => {
    const sha = await publish("attempt");
    await fetchTip(sha);
    const reason = new Error("cancelled");

    await expect(fetchTip(sha, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it("throws for a task that published nothing", async () => {
    await expect(fetchTip(null)).rejects.toThrow("published nothing");
  });
});
