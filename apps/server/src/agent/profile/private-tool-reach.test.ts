import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { AttachmentStore } from "../../transport/attachment-store.js";
import { builtInToolSpecs } from "../built-ins.js";
import { createDocumentTools } from "../document-tools.js";
import {
  PRIVATE_PROFILE_CLOSED_TOOLS,
  TOOLS_KNOWN_INSIDE,
  TOOLS_REACHING_OUTSIDE,
} from "../tool-matchers.js";
import { createWebTools } from "../web-tools.js";
import { privateToolReach } from "./private-tool-reach.js";

describe("privateToolReach", () => {
  it("reports what may reach outside, what is closed and what offers nothing", () => {
    expect(
      privateToolReach([
        "memory_recall",
        "web_search",
        "digest",
        "mcp__mail__*",
        "memory_retain",
        "*",
        "!web_search",
      ]),
    ).toEqual({
      outside: ["web_search", "digest", "mcp__mail__*"],
      closed: ["memory_retain"],
      ignored: ["*", "!web_search"],
    });
  });

  // A new built-in is reported as reaching outside until someone decides otherwise here.
  it("has decided on every built-in", () => {
    const names = builtInToolSpecs({
      webTools: createWebTools(undefined, undefined, async () => []),
      documentTools: createDocumentTools(mock<AttachmentStore>()),
    }).map((spec) => spec.name);
    const decided = [
      ...TOOLS_KNOWN_INSIDE,
      ...TOOLS_REACHING_OUTSIDE,
      ...PRIVATE_PROFILE_CLOSED_TOOLS,
    ];
    // Two come from elsewhere: the registry's own, and the image tool, there once a model is.
    expect([...names, "get_current_time", "generate_image"].toSorted()).toEqual(decided.toSorted());
  });
});
