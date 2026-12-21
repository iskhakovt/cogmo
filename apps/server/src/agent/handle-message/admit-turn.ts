import type { VoiceMode } from "../store/index.js";
import type { CooldownState } from "../store/schema.js";

/** The conversation row the turn loads at its start. */
export interface AdmittedConversation {
  id: string;
  userId: string;
  profileId: string;
  isPrivate: boolean;
  cooldownState: CooldownState | null;
  voiceMode: VoiceMode | null;
}

/** The profile and models the turn stamps on every row it writes. */
export interface TurnSnapshot {
  profileId: string;
  model: string;
  summarizationModel: string;
}
