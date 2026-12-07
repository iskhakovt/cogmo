/**
 * The port through which anything outside transport acts on a channel
 * (design/transport/adapters.md → Channel actions): an action addressed by
 * channel id, performed by that channel's running adapter.
 */

import type { Adapter, ChannelAction, ChannelActionVerdict, StreamingAdapter } from "./types.js";
import { ChannelActionSchema } from "./types.js";

/** The adapter's verdict, or `no_channel` when no adapter runs for the id in this process. */
export type ChannelActionOutcome = ChannelActionVerdict | { kind: "no_channel" };

export interface ChannelActions {
  perform(channelId: string, action: ChannelAction): Promise<ChannelActionOutcome>;
}

/** Over the running adapters by channel id, the map `startChannels` returns. */
export function createChannelActions(
  adapters: ReadonlyMap<string, { adapter: Adapter | StreamingAdapter }>,
): ChannelActions {
  return {
    async perform(channelId, action) {
      const entry = adapters.get(channelId);
      if (entry === undefined) return { kind: "no_channel" };
      if (entry.adapter.act === undefined) return { kind: "unsupported" };
      // The action may come from workflow history; the adapter receives only a valid one.
      return entry.adapter.act(ChannelActionSchema.parse(action));
    },
  };
}
