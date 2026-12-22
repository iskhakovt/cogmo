import { match } from "ts-pattern";
import type { TurnBatchSource } from "../store/turns.js";

/** How a turn's requests cache, and the sites its prefix checks report under. */
export interface RequestClass {
  cache: "chat" | "stage";
  /** The site of the turn's iterations. */
  site: "iteration" | "stage";
  /** The site of its forks: the summarization and the degraded reply's synthesis. */
  forkSite: "fork" | "stage";
}

/**
 * By the turn's source: a pipeline stage sends a prefix of its own, its forks
 * included (design/prompt-caching.md → Head check, Retention).
 */
export function requestClass(source: TurnBatchSource): RequestClass {
  return match(source)
    .returnType<RequestClass>()
    .with("user", "scheduled", () => ({ cache: "chat", site: "iteration", forkSite: "fork" }))
    .with("pipeline", () => ({ cache: "stage", site: "stage", forkSite: "stage" }))
    .exhaustive();
}
