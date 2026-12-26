import { describe, expect, it } from "vitest";
import { builtInToolSpecs } from "../built-ins.js";
import { PRIVATE_PROFILE_CLOSED_TOOLS } from "../tool-matchers.js";
import { privateToolReach, TOOLS_KNOWN_INSIDE } from "./private-tool-reach.js";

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
    const reaching = builtInToolSpecs({ webTools: [], documentTools: [] })
      .map((spec) => spec.name)
      .filter((name) => !TOOLS_KNOWN_INSIDE.has(name) && !PRIVATE_PROFILE_CLOSED_TOOLS.has(name));
    expect(reaching).toEqual(["delegate_coding"]);
  });
});
