import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import type { DockerFacade } from "./docker-facade.js";

export type SandboxRuntime = "sysbox" | "runc";

/** Maps the env-level `SANDBOX_RUNTIME` ("sysbox" | "runc") to the actual Docker runtime name. */
export function dockerRuntimeName(r: SandboxRuntime): "sysbox-runc" | "runc" {
  return r === "sysbox" ? "sysbox-runc" : "runc";
}

/**
 * Docker always sends `SecurityOptions`, as `null` when the list is empty;
 * a rootless daemon's list always holds `name=rootless`.
 */
const SecurityOptionsSchema = z.object({
  SecurityOptions: z.array(z.string()).nullable(),
});

/**
 * Whether a daemon runs rootless, from its `GET /info` body: `name=rootless`
 * among its `SecurityOptions`, where `null` is the empty list. A body
 * without them as a list of strings or `null` says neither, so it is
 * `malformed`: that includes the `Buffer` dockerode answers with for a body
 * that isn't JSON, or is JSON `null`.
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
 * Confirm the configured runtime is registered on the host Docker daemon.
 * Throws — never falls back. The caller surfaces this at startup so
 * misconfiguration fails loudly rather than silently downgrading isolation.
 */
export async function assertRuntimeAvailable(
  docker: DockerFacade,
  runtime: SandboxRuntime,
): Promise<void> {
  const target = dockerRuntimeName(runtime);
  const info = await docker.info();
  const runtimes = info.Runtimes ?? {};
  if (!(target in runtimes)) {
    const registered = Object.keys(runtimes).join(", ") || "<none>";
    throw new Error(
      `SANDBOX_RUNTIME=${runtime} requires Docker runtime '${target}' to be registered, ` +
        `but the daemon only knows: ${registered}. Install sysbox via the .deb package, or ` +
        `set SANDBOX_RUNTIME=runc explicitly to opt into the unisolated runtime (dev/CI only).`,
    );
  }
}
