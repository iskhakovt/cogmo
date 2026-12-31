import type { AdapterModule } from "./adapter-module.js";
import type { ReachableChannel } from "./store/index.js";

/** Whether someone can read what is sent to the chat now. */
export type IsSomeoneThere = (
  chat: Pick<ReachableChannel, "channelType" | "platformAddress">,
) => boolean;

/**
 * Asks the chat's channel (`AdapterModule.isSomeoneThere`). A channel type this
 * build has no adapter for counts: setup creates none, and its liveness check
 * always warns.
 */
export function askChannels(
  modules: ReadonlyMap<string, Pick<AdapterModule, "isSomeoneThere">>,
  streams: Parameters<NonNullable<AdapterModule["isSomeoneThere"]>>[1],
): IsSomeoneThere {
  return ({ channelType, platformAddress }) =>
    modules.get(channelType)?.isSomeoneThere?.(platformAddress, streams) ?? true;
}
