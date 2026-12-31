import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mockAgentStore } from "../../test/factories.js";
import { createProfileClass } from "./create-profile-class.js";

const FAKE_TX = { __mockTx: true } as never;
const ARGS = { userId: "user-1", name: "game", description: "games" };
const GRANTED = {
  name: "notes",
  memoryScope: { compartments: ["work"], trust: ["any"], profileClasses: ["game"] },
};

describe("createProfileClass", () => {
  it("registers a class no memory scope names", async () => {
    const created = { id: "c-1", ...ARGS };
    const agentStore = mockAgentStore({
      listProfiles: vi.fn().mockResolvedValue([{ name: "notes", memoryScope: null }]),
      createProfileClass: vi.fn().mockResolvedValue(ok(created)),
    });

    const res = await createProfileClass(FAKE_TX, agentStore, ARGS);

    expect(res._unsafeUnwrap()).toBe(created);
    expect(agentStore.createProfileClass).toHaveBeenCalledWith(FAKE_TX, ARGS);
  });

  it("refuses a class a memory scope names already, listing the profiles", async () => {
    const agentStore = mockAgentStore({ listProfiles: vi.fn().mockResolvedValue([GRANTED]) });

    const res = await createProfileClass(FAKE_TX, agentStore, ARGS);

    expect(res._unsafeUnwrapErr()).toEqual({ kind: "named_in_scope", profiles: ["notes"] });
    expect(agentStore.createProfileClass).not.toHaveBeenCalled();
  });

  it("reports an existing class as taken, not as named in a scope", async () => {
    const taken = err({ kind: "profile_class_name_taken", name: "game" });
    const agentStore = mockAgentStore({
      listProfiles: vi.fn().mockResolvedValue([GRANTED]),
      listProfileClasses: vi.fn().mockResolvedValue([{ name: "game", restricted: false }]),
      createProfileClass: vi.fn().mockResolvedValue(taken),
    });

    expect(await createProfileClass(FAKE_TX, agentStore, ARGS)).toEqual(taken);
  });
});
