/**
 * Where a process's Temporal namespace stands against the handover in force
 * (design/temporal-rebuild.md → States). `serve`'s boot, a one-shot command
 * that publishes and `cogmo temporal rebuild` all decide on it.
 */

import { match } from "ts-pattern";
import type { CurrentCutover, Cutover } from "../store/index.js";

export type HandoverStanding =
  /** No boot has handed this database's work over. */
  | { at: "none" }
  /** Handed to this namespace, the re-arm not finished. */
  | { at: "rearming"; cutover: Cutover }
  /** Handed to this namespace, which holds the live work. */
  | { at: "done"; cutover: Cutover }
  /** Handed to another namespace. */
  | { at: "elsewhere"; cutover: CurrentCutover };

export function handoverStanding(
  current: CurrentCutover | undefined,
  namespaceId: string,
): HandoverStanding {
  if (current === undefined) return { at: "none" };
  if (current.namespaceId !== namespaceId) return { at: "elsewhere", cutover: current };
  return match(current.status)
    .returnType<HandoverStanding>()
    .with("rearming", "done", (at) => ({ at, cutover: current }))
    .exhaustive();
}
