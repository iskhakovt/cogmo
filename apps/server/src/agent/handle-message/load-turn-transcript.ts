import type { TurnHistory } from "../conversation/load-turn-history.js";

export interface TurnTranscript {
  /** The compacted view with stored turn contexts. */
  history: TurnHistory;
  /** The turn's own user row, `turns.user_message_id`. */
  turn: { id: string; createdAt: string };
}
