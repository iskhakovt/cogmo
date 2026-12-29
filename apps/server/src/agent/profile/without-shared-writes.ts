import { err } from "neverthrow";
import { SKILLS_CODING_REPO_NAME } from "../../skills/repo.js";
import type { Service } from "../service.js";

/**
 * A private profile's `Service`: reads as `service` does, and refuses each
 * write another profile would read (design/agents.md → Private Profiles).
 */
export function withoutSharedWrites(service: Service): Service {
  const { coding, skills } = service;
  const refused = async () => err({ kind: "private_profile" } as const);
  return {
    ...service,
    memory: { ...service.memory, retain: refused, stageRetain: refused },
    files: { ...service.files, write: refused, edit: refused },
    coreMemory: {
      ...service.coreMemory,
      update: async () => err({ code: "private_profile" }),
    },
    // A task there registers its skill when its pull request opens.
    ...(coding !== undefined && {
      coding: {
        ...coding,
        delegate: async (input) =>
          input.repoName === SKILLS_CODING_REPO_NAME
            ? {
                taskId: null,
                status: "rejected",
                reason:
                  "This profile is private, and a skill is offered in every profile. Ask for it in another one.",
              }
            : coding.delegate(input),
      },
    }),
    ...(skills !== undefined && { skills: { ...skills, draft: refused } }),
  };
}
