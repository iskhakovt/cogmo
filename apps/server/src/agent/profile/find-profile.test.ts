import { describe, expect, it, vi } from "vitest";
import { expectOk } from "../../test/assertions.js";
import { FAKE_TX, mockAgentStore } from "../../test/factories.js";
import { findProfile } from "./find-profile.js";

/** Finds among profiles given as `[id, name]`. */
async function find(nameOrId: string, ...known: ReadonlyArray<[id: string, name: string]>) {
  const listProfiles = vi.fn().mockResolvedValue(known.map(([id, name]) => ({ id, name })));
  const found = await findProfile(FAKE_TX, mockAgentStore({ listProfiles }), {
    userId: "user-1",
    nameOrId,
  });
  expect(listProfiles).toHaveBeenCalledWith(FAKE_TX, "user-1");
  return found;
}

describe("findProfile", () => {
  it("finds a profile by its name or its id", async () => {
    expect(expectOk(await find("mail", ["p-1", "chat"], ["p-2", "mail"])).id).toBe("p-2");
    expect(expectOk(await find("p-1", ["p-1", "chat"], ["p-2", "mail"])).id).toBe("p-1");
  });

  it("takes an id over a name that spells it", async () => {
    expect(expectOk(await find("p-2", ["p-1", "p-2"], ["p-2", "mail"])).id).toBe("p-2");
  });

  it("refuses a name two profiles share, giving their ids", async () => {
    expect((await find("mail", ["p-1", "mail"], ["p-2", "mail"]))._unsafeUnwrapErr()).toEqual({
      kind: "ambiguous_profile",
      ids: ["p-1", "p-2"],
    });
  });

  it("names the profiles there are when none matches", async () => {
    expect((await find("mial", ["p-1", "chat"], ["p-2", "mail"]))._unsafeUnwrapErr()).toEqual({
      kind: "unknown_profile",
      known: ["chat", "mail"],
    });
  });
});
