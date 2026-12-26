import { describe, expect, it, vi } from "vitest";
import { fakeRunInTx, mockAgentStore } from "../../test/factories.js";
import type { AgentStore } from "../store/index.js";
import { createPrivateProfileCheck } from "./private-profile-check.js";

function checkOver(hasPrivateProfile: AgentStore["hasPrivateProfile"]) {
  return createPrivateProfileCheck({
    runInTx: fakeRunInTx,
    agentStore: mockAgentStore({ hasPrivateProfile }),
  });
}

describe("createPrivateProfileCheck", () => {
  it("reads each time, so it sees a mark and the last private profile's deletion", async () => {
    const read = vi
      .fn<AgentStore["hasPrivateProfile"]>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const check = checkOver(read);

    expect(await check()).toBe(false);
    expect(await check()).toBe(true);
    expect(await check()).toBe(false);
  });

  it("answers yes while a read is stuck, starting no other, and reads again once it ends", async () => {
    const stuck = Promise.withResolvers<boolean>();
    const read = vi
      .fn<AgentStore["hasPrivateProfile"]>()
      .mockReturnValueOnce(stuck.promise)
      .mockResolvedValue(false);
    const check = checkOver(read);

    expect(await check()).toBe(true);
    const asked = performance.now();
    expect(await check()).toBe(true);
    expect(performance.now() - asked).toBeLessThan(1_000);
    expect(read).toHaveBeenCalledOnce();

    stuck.resolve(false);
    await vi.waitFor(async () => expect(await check()).toBe(false));
  });

  it("runs one read at a time, calls made meanwhile sharing one started after them", async () => {
    const first = Promise.withResolvers<boolean>();
    const read = vi
      .fn<AgentStore["hasPrivateProfile"]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(true);
    const check = checkOver(read);

    const before = check();
    const during = Array.from({ length: 50 }, () => check());
    expect(read).toHaveBeenCalledOnce();

    first.resolve(false);
    expect(await before).toBe(false);
    expect(new Set(await Promise.all(during))).toEqual(new Set([true]));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("answers yes when the read fails, and reads again the next time", async () => {
    const read = vi
      .fn<AgentStore["hasPrivateProfile"]>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(false);
    const check = checkOver(read);

    expect(await check()).toBe(true);
    expect(await check()).toBe(false);
  });
});
