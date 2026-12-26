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

  it("answers yes when the read never ends", async () => {
    const check = checkOver(vi.fn(() => new Promise<boolean>(() => undefined)));

    expect(await check()).toBe(true);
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
