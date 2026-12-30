import type { SessionSandbox } from "../../sandbox/index.js";

/**
 * `sandbox`, refusing a skills session with any way out but its egress socket
 * (design/skills-egress.md → Egress proxy → One path). A session of another kind,
 * such as the venv reaper's, is created on the sandbox itself.
 */
export function confinedSandbox(sandbox: SessionSandbox): SessionSandbox {
  return {
    ensureImagePresent: (image) => sandbox.ensureImagePresent(image),
    create: async (spec) => {
      if (spec.network !== "none" || spec.egressSocket === undefined || spec.dockerSocket) {
        throw new Error("a skills session behind the egress proxy has its egress socket alone");
      }
      return sandbox.create(spec);
    },
    delete: (session) => sandbox.delete(session),
  };
}
