import { describe, expect, it, vi } from "vitest";
import { mockAgentStore } from "../../test/factories.js";
import { IDENTITY_BLOCK_KEY } from "./scope.js";
import { setProfileClassRestricted } from "./set-profile-class-restricted.js";

const FAKE_TX = { __mockTx: true } as never;

function store(keys: ReadonlyArray<string>, restricted = true) {
  return mockAgentStore({
    listProfileClasses: vi.fn().mockResolvedValue([{ name: "game", restricted }]),
    listCoreMemoryKeys: vi.fn().mockResolvedValue(keys),
    setProfileClassRestricted: vi.fn().mockResolvedValue({ updated: true }),
    deleteCoreMemoryBlock: vi.fn().mockResolvedValue(undefined),
  });
}

describe("setProfileClassRestricted", () => {
  it("restricting never reads or deletes blocks", async () => {
    const agentStore = store([IDENTITY_BLOCK_KEY]);

    const res = await setProfileClassRestricted(FAKE_TX, agentStore, {
      userId: "user-1",
      name: "game",
      restricted: true,
      confirm: false,
    });

    expect(res._unsafeUnwrap()).toEqual({ overrideDeleted: false });
    expect(agentStore.listCoreMemoryKeys).not.toHaveBeenCalled();
    expect(agentStore.deleteCoreMemoryBlock).not.toHaveBeenCalled();
  });

  it("refuses an unconfirmed unrestrict that would delete the identity override", async () => {
    const agentStore = store([IDENTITY_BLOCK_KEY, "preferences"]);

    const res = await setProfileClassRestricted(FAKE_TX, agentStore, {
      userId: "user-1",
      name: "game",
      restricted: false,
      confirm: false,
    });

    expect(res._unsafeUnwrapErr()).toEqual({
      kind: "unconfirmed",
      opens: true,
      deletesIdentity: true,
    });
    expect(agentStore.setProfileClassRestricted).not.toHaveBeenCalled();
  });

  it("a confirmed unrestrict clears the flag and deletes only the identity override", async () => {
    const agentStore = store([IDENTITY_BLOCK_KEY, "preferences"]);

    const res = await setProfileClassRestricted(FAKE_TX, agentStore, {
      userId: "user-1",
      name: "game",
      restricted: false,
      confirm: true,
    });

    expect(res._unsafeUnwrap()).toEqual({ overrideDeleted: true });
    expect(agentStore.setProfileClassRestricted).toHaveBeenCalledWith(
      FAKE_TX,
      "user-1",
      "game",
      false,
    );
    expect(agentStore.deleteCoreMemoryBlock).toHaveBeenCalledTimes(1);
    expect(agentStore.deleteCoreMemoryBlock).toHaveBeenCalledWith(FAKE_TX, {
      userId: "user-1",
      profileClass: "game",
      key: IDENTITY_BLOCK_KEY,
    });
  });

  it("refuses an unconfirmed unrestrict of a class without an override: it opens its memories", async () => {
    const agentStore = store(["preferences"]);

    const res = await setProfileClassRestricted(FAKE_TX, agentStore, {
      userId: "user-1",
      name: "game",
      restricted: false,
      confirm: false,
    });

    expect(res._unsafeUnwrapErr()).toEqual({
      kind: "unconfirmed",
      opens: true,
      deletesIdentity: false,
    });
    expect(agentStore.setProfileClassRestricted).not.toHaveBeenCalled();
  });

  it("needs no confirmation to unrestrict a class that is open already", async () => {
    const agentStore = store(["preferences"], false);

    const res = await setProfileClassRestricted(FAKE_TX, agentStore, {
      userId: "user-1",
      name: "game",
      restricted: false,
      confirm: false,
    });

    expect(res._unsafeUnwrap()).toEqual({ overrideDeleted: false });
  });

  it("reports not_found and changes nothing when no class matched", async () => {
    const agentStore = store([IDENTITY_BLOCK_KEY]);

    const res = await setProfileClassRestricted(FAKE_TX, agentStore, {
      userId: "user-1",
      name: "ghost",
      restricted: false,
      confirm: true,
    });

    expect(res._unsafeUnwrapErr()).toEqual({ kind: "not_found" });
    expect(agentStore.setProfileClassRestricted).not.toHaveBeenCalled();
    expect(agentStore.deleteCoreMemoryBlock).not.toHaveBeenCalled();
  });
});
