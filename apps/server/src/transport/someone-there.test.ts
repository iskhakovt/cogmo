import { expect, it } from "vitest";
import { adaptersByType } from "./adapters/index.js";
import { clientAddress } from "./direct/client-address.js";
import { askChannels } from "./someone-there.js";

const CLIENT = clientAddress("019d0000-0000-7000-8000-000000000001", "main");

it.each([
  { chat: "a Telegram chat", channelType: "telegram", platformAddress: "42", there: true },
  { chat: "a Direct client", channelType: "direct", platformAddress: CLIENT, there: true },
  { chat: "a Direct address", channelType: "direct", platformAddress: "open", there: false },
  { chat: "an open tab", channelType: "web", platformAddress: "open", there: true },
  { chat: "a closed tab", channelType: "web", platformAddress: "closed", there: false },
  { chat: "an unknown channel", channelType: "carrier-pigeon", platformAddress: "7", there: true },
])("$chat: $there", ({ channelType, platformAddress, there }) => {
  const isSomeoneThere = askChannels(adaptersByType, { has: (address) => address === "open" });
  expect(isSomeoneThere({ channelType, platformAddress })).toBe(there);
});
