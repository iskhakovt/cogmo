import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import type { DockerFacade } from "./docker-facade.js";

/**
 * The OCI runtime every Local-Docker container runs under, task containers
 * and their children alike: their `HostConfig.Runtime`, and the
 * `containers.runtime` their rows record (design/sandbox.md → Runtime).
 */
export const OCI_RUNTIME = "runc";

const SecurityOptionsSchema = z.object({
  SecurityOptions: z.array(z.string()).nullable(),
});

/**
 * Whether a daemon runs rootless, from its `GET /info` body: `name=rootless`
 * among its `SecurityOptions`. Docker always sends the key, as `null` for an
 * empty list, and a rootless daemon's list always holds `name=rootless`, so
 * `null` reads as rootful. A body without the key as a list of strings or
 * `null` says neither, so it is `malformed`: that includes the `Buffer`
 * dockerode answers with for a body that isn't JSON, or is JSON `null`.
 */
export function rootlessFromInfo(
  info: unknown,
): Result<boolean, { kind: "malformed"; message: string }> {
  const parsed = SecurityOptionsSchema.safeParse(info);
  if (parsed.success) return ok((parsed.data.SecurityOptions ?? []).includes("name=rootless"));
  const issues = parsed.error.issues.map((issue) =>
    issue.path.length === 0 ? issue.message : `${issue.message} at ${issue.path.join(".")}`,
  );
  return err({ kind: "malformed", message: `unreadable SecurityOptions: ${issues.join("; ")}` });
}

/**
 * Confirm {@link OCI_RUNTIME} is registered on the host Docker daemon.
 * Throws — never falls back. The caller surfaces this at startup so
 * misconfiguration fails loudly.
 */
export async function assertRuntimeAvailable(docker: DockerFacade): Promise<void> {
  const info = await docker.info();
  const runtimes = info.Runtimes ?? {};
  if (!(OCI_RUNTIME in runtimes)) {
    const registered = Object.keys(runtimes).join(", ") || "<none>";
    throw new Error(
      `The sandbox requires Docker runtime '${OCI_RUNTIME}' to be registered, ` +
        `but the daemon only knows: ${registered}. The sandbox runs on a rootless Docker ` +
        `daemon, which registers runc by default (design/sandbox.md → Runtime).`,
    );
  }
}
