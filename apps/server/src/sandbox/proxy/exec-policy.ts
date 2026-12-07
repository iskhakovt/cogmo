/**
 * The policy for `POST /containers/{id}/exec` (design/sandbox.md → Proxy
 * Design → Exec policy): the body is rebuilt from the allowlisted fields
 * under the same key rules as a create, and a `SYSBOX_` env entry is denied.
 * `Privileged` is not on the allowlist, so it is dropped when `false` and
 * denied otherwise. An exec into the task's own container that names a
 * non-empty `User` is denied, so the exec runs as that container's user.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { type ExecBody, ExecBodySchema } from "./body-schemas.js";
import { parseBody } from "./key-rules.js";
import { denied, type ProxyRejection } from "./rejection.js";
import { checkSysboxEnv } from "./sysbox-env.js";

/** The body's checks that hold whichever container it names, run before any lookup. */
export function applyExecPolicy(raw: Buffer): Result<ExecBody, ProxyRejection> {
  return parseBody(raw, ExecBodySchema).andThen((body) =>
    checkSysboxEnv(body.Env, "Env").map(() => body),
  );
}

/**
 * The body to forward for an exec into `target`, the task's own container or
 * one of its children. On the task's own container any non-empty `User` is
 * denied, whatever it names: the proxy cannot resolve a name or uid inside
 * the container, which is created with `CapDrop: ["ALL"]` and
 * `no-new-privileges` (design/sandbox.md → Hardening). The rule keeps the
 * daemon from starting an exec there as a user the task names.
 */
export function execBodyFor(
  body: ExecBody,
  target: "task" | "child",
): Result<Buffer, ProxyRejection> {
  return match<{ target: "task" | "child"; user: string }, Result<Buffer, ProxyRejection>>({
    target,
    user: body.User ?? "",
  })
    .with({ target: "task", user: "" }, { target: "child" }, () =>
      ok(Buffer.from(JSON.stringify(body), "utf8")),
    )
    .with({ target: "task" }, ({ user }) =>
      err(denied(`User ${JSON.stringify(user)} on an exec into the task's own container`)),
    )
    .exhaustive();
}
