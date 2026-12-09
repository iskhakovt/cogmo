/**
 * The port through which anything outside transport acts on a channel
 * (design/transport/adapters.md → Channel actions): an action addressed by
 * channel id, performed by that channel's running adapter.
 */

import {
  type Adapter,
  type ChannelAction,
  type ChannelActionKind,
  ChannelActionSchema,
  type ChannelActionVerdict,
  type StreamingAdapter,
} from "./types.js";

/** The adapter's verdict on an action of kind `K`, or `no_channel` when no adapter runs for the id in this process. */
export type ChannelActionResult<K extends ChannelActionKind> =
  | ChannelActionVerdict<K>
  | { kind: "no_channel" };

export interface ChannelActions {
  perform<A extends ChannelAction>(
    channelId: string,
    action: A,
  ): Promise<ChannelActionResult<A["kind"]>>;
}

function isVerdictFor<K extends ChannelActionKind>(
  verdict: ChannelActionVerdict<ChannelActionKind>,
  kind: K,
): verdict is ChannelActionVerdict<K> {
  return verdict.kind === "unsupported" || verdict.action === kind;
}

/** Over the running adapters by channel id, the map `startChannels` returns. */
export function createChannelActions(
  adapters: ReadonlyMap<string, { adapter: Adapter | StreamingAdapter }>,
): ChannelActions {
  async function perform<A extends ChannelAction>(
    channelId: string,
    action: A,
  ): Promise<ChannelActionResult<A["kind"]>> {
    const entry = adapters.get(channelId);
    if (entry === undefined) return { kind: "no_channel" };
    if (entry.adapter.act === undefined) return { kind: "unsupported" };
    // The action may come from workflow history; the adapter receives only a valid one.
    const verdict = await entry.adapter.act(ChannelActionSchema.parse(action));
    if (isVerdictFor<A["kind"]>(verdict, action.kind)) return verdict;
    // An adapter's verdict names the action it answers; another kind is a bug in the adapter.
    throw new Error(`channel ${channelId} answered a ${action.kind} action with another kind`);
  }
  return { perform };
}
