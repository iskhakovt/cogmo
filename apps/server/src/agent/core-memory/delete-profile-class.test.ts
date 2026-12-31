import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mockAgentStore } from "../../test/factories.js";
import { deleteProfileClass } from "./delete-profile-class.js";

const FAKE_TX = { __mockTx: true } as never;
const ARGS = { userId: "user-1", name: "game", confirm: false };

const grants = (...profileClasses: string[]) => ({
  compartments: ["work"],
  trust: ["any"],
  profileClasses,
});

function store(opts: {
  restricted?: boolean;
  keys?: string[];
  profiles?: ReadonlyArray<object>;
  deleted?: Awaited<ReturnType<ReturnType<typeof mockAgentStore>["deleteProfileClass"]>>;
}) {
  return mockAgentStore({
    listProfileClasses: vi
      .fn()
      .mockResolvedValue([{ name: "game", restricted: opts.restricted ?? false }]),
    listProfiles: vi.fn().mockResolvedValue(opts.profiles ?? []),
    listCoreMemoryKeys: vi.fn().mockResolvedValue(opts.keys ?? []),
    deleteProfileClass: vi.fn().mockResolvedValue(opts.deleted ?? ok({ deleted: true })),
  });
}

describe("deleteProfileClass", () => {
  it("deletes an open class nothing uses without asking for confirmation", async () => {
    const agentStore = store({
      profiles: [{ name: "other", userId: "user-1", profileClass: "work", memoryScope: null }],
    });

    const res = await deleteProfileClass(FAKE_TX, agentStore, ARGS);

    expect(res.isOk()).toBe(true);
    expect(agentStore.deleteProfileClass).toHaveBeenCalledWith(FAKE_TX, "user-1", "game");
  });

  it.each([
    {
      why: "restricted, even when confirmed",
      state: { restricted: true },
      confirm: true,
      refusal: { kind: "restricted" },
    },
    {
      why: "the class of one of the user's profiles, before its blocks",
      state: {
        keys: ["preferences"],
        profiles: [
          { name: "shared", userId: null, profileClass: "game", memoryScope: null },
          { name: "mine", userId: "user-1", profileClass: "game", memoryScope: null },
        ],
      },
      confirm: true,
      refusal: { kind: "in_use", assigned: ["mine"], scoped: [] },
    },
    {
      why: "named in a memory scope, an org profile's included",
      state: {
        profiles: [
          {
            name: "shared",
            userId: null,
            profileClass: null,
            memoryScope: grants("work", "game"),
          },
          { name: "mine", userId: "user-1", profileClass: null, memoryScope: grants("game") },
          { name: "other", userId: "user-1", profileClass: null, memoryScope: grants("work") },
        ],
      },
      confirm: true,
      refusal: { kind: "in_use", assigned: [], scoped: ["shared", "mine"] },
    },
    {
      why: "holding core-memory blocks, unconfirmed",
      state: { keys: ["identity", "preferences"] },
      confirm: false,
      refusal: { kind: "has_blocks", keys: ["identity", "preferences"] },
    },
  ])("refuses a class that is $why", async ({ state, confirm, refusal }) => {
    const agentStore = store(state);

    const res = await deleteProfileClass(FAKE_TX, agentStore, { ...ARGS, confirm });

    expect(res._unsafeUnwrapErr()).toEqual(refusal);
    expect(agentStore.deleteProfileClass).not.toHaveBeenCalled();
  });

  it("deletes a class with blocks once confirmed", async () => {
    const agentStore = store({ keys: ["preferences"] });

    const res = await deleteProfileClass(FAKE_TX, agentStore, { ...ARGS, confirm: true });

    expect(res.isOk()).toBe(true);
  });

  it("passes the store's in-use refusal through", async () => {
    const agentStore = store({
      deleted: err({ kind: "profile_class_in_use", profiles: ["mine"] }),
    });

    const res = await deleteProfileClass(FAKE_TX, agentStore, ARGS);

    expect(res._unsafeUnwrapErr()).toEqual({ kind: "in_use", assigned: ["mine"], scoped: [] });
  });

  it("reports not_found for a class the user doesn't have", async () => {
    const agentStore = store({});

    const res = await deleteProfileClass(FAKE_TX, agentStore, { ...ARGS, name: "ghost" });

    expect(res._unsafeUnwrapErr()).toEqual({ kind: "not_found" });
  });
});
