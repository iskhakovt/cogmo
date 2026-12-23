import { z } from "zod";

/** The OCI runtimes the sandbox accepts (design/sandbox.md → Runtime). */
export const SandboxRuntimeSchema = z.enum(["runc"]);

/**
 * `SANDBOX_BACKEND`: `local-docker`, the only backend, and the default when
 * unset or empty. Any other value, such as `daytona`, is refused before a
 * database connection, with the configurations that run.
 */
export const SandboxBackendSchema = z
  .enum(["local-docker"], {
    error: () =>
      "the only sandbox backend is local-docker: set SANDBOX_BACKEND=local-docker or leave it " +
      `unset, with SANDBOX_RUNTIME=${SandboxRuntimeSchema.options.join(" or ")}, or with ` +
      "SANDBOX_RUNTIME unset to run without a sandbox",
  })
  .default("local-docker");
