import { err } from "neverthrow";
import type { Service } from "../service.js";

/**
 * A private profile's `Service`: reads as `service` does, and refuses each
 * write another profile would read (design/agents.md → Private Profiles).
 */
export function withoutSharedWrites(service: Service): Service {
  const refused = async () => err({ kind: "private_profile" } as const);
  return {
    ...service,
    memory: { ...service.memory, retain: refused, stageRetain: refused },
    files: { ...service.files, write: refused, edit: refused },
    coreMemory: {
      ...service.coreMemory,
      update: async () => err({ code: "private_profile" }),
    },
  };
}
