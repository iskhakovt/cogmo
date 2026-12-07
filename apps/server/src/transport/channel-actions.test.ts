import { describe, expect, it, vi } from "vitest";
import { createChannelActions } from "./channel-actions.js";
import type { Adapter, ChannelAction } from "./types.js";

const EDIT: ChannelAction = {
  kind: "edit_boundary_prompt",
  boundaryId: "b-1",
  platformAddress: "42",
  promptMessageId: "9001",
  reason: "user_fresh",
};

// Hand-built: `mock<Adapter>()` would auto-mock the optional `act` it must lack.
function adapterWith(act: Adapter["act"]): { adapter: Adapter } {
  return {
    adapter: {
      stop: vi.fn(),
      liveness: vi.fn(),
      deliver: vi.fn(),
      ...(act !== undefined && { act }),
    },
  };
}

describe("createChannelActions", () => {
  it("performs the action on the adapter running for the channel, returning its verdict", async () => {
    const tg = vi.fn<NonNullable<Adapter["act"]>>().mockResolvedValue({ kind: "edited" });
    const other = vi.fn<NonNullable<Adapter["act"]>>().mockResolvedValue({ kind: "edited" });
    const actions = createChannelActions(
      new Map([
        ["other", adapterWith(other)],
        ["tg", adapterWith(tg)],
      ]),
    );

    expect(await actions.perform("tg", EDIT)).toEqual({ kind: "edited" });
    expect(tg).toHaveBeenCalledWith(EDIT);
    expect(other).not.toHaveBeenCalled();
  });

  it("returns no_channel when no adapter runs for the id", async () => {
    const actions = createChannelActions(new Map());

    expect(await actions.perform("gone", EDIT)).toEqual({ kind: "no_channel" });
  });

  it("returns unsupported when the channel's adapter takes no actions", async () => {
    const actions = createChannelActions(new Map([["web", adapterWith(undefined)]]));

    expect(await actions.perform("web", EDIT)).toEqual({ kind: "unsupported" });
  });

  it("refuses an action its schema rejects before the adapter sees it", async () => {
    const act = vi.fn<NonNullable<Adapter["act"]>>();
    const actions = createChannelActions(new Map([["tg", adapterWith(act)]]));
    const malformed = { ...EDIT, reason: "nope" } as unknown as ChannelAction;

    await expect(actions.perform("tg", malformed)).rejects.toThrow();
    expect(act).not.toHaveBeenCalled();
  });
});
