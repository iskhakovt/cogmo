import { adaptersByType } from "../transport/adapters/index.js";
import { askChannels, type IsSomeoneThere } from "../transport/someone-there.js";

/** Every channel's own answer, with the Web UI tabs `isTabOpen` names open. */
export function someoneThere(isTabOpen: (platformAddress: string) => boolean): IsSomeoneThere {
  return askChannels(adaptersByType, { has: isTabOpen });
}
