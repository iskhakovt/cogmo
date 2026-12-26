import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SkillsRepo } from "../skill-files.js";
import { readSkillSource, type SkillSource } from "../skill-source.js";
import { skillEgressLoader } from "./load-skill-egress.js";

vi.mock("../skill-source.js", () => ({ readSkillSource: vi.fn() }));

const repo = mock<SkillsRepo>();
const read = vi.mocked(readSkillSource);

function source(network?: { allow: string[] }, secrets: SkillSource["manifest"]["secrets"] = []) {
  return ok({
    ...mock<SkillSource>(),
    manifest: { network, tier: "container", secrets } as SkillSource["manifest"],
  });
}

beforeEach(() => {
  read.mockReset();
});

describe("skillEgressLoader", () => {
  it("reads each version's policy once", async () => {
    read.mockImplementation(async (_repo, _name, sha) => source({ allow: [`${sha}.test`] }));
    const load = skillEgressLoader(repo);

    expect(await load("a", "one")).toEqual({ allow: ["one.test"], tier: "container", bound: [] });
    expect(await load("a", "two")).toEqual({ allow: ["two.test"], tier: "container", bound: [] });
    expect(await load("a", "one")).toEqual({ allow: ["one.test"], tier: "container", bound: [] });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("names the secrets the manifest binds to a place, and no raw one", async () => {
    const binding = {
      destination: "https://one.test/*",
      location: "query",
      query: "key",
    } as const;
    read.mockResolvedValue(
      source(undefined, [
        "raw",
        { name: "bound", binding },
        { name: "unplaced", binding: { destination: "https://one.test/*" } },
      ]),
    );

    const { bound } = await skillEgressLoader(repo)("a", "one");

    expect(bound).toEqual([{ name: "bound", binding }]);
  });

  it("allows nothing to a skill with no network block", async () => {
    read.mockResolvedValue(source());
    expect(await skillEgressLoader(repo)("a", "one")).toEqual({
      allow: [],
      tier: "container",
      bound: [],
    });
  });

  it("throws for a version it cannot read, and reads it again", async () => {
    read.mockResolvedValueOnce(err({ kind: "commit_not_found" }));
    read.mockResolvedValueOnce(source({ allow: ["x.test"] }));
    const load = skillEgressLoader(repo);

    await expect(load("a", "one")).rejects.toThrow("a@one cannot be read: commit_not_found");
    expect(await load("a", "one")).toEqual({ allow: ["x.test"], tier: "container", bound: [] });
  });
});
