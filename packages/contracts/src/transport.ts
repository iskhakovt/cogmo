/**
 * Transport admin-surface contracts shared with the web client: the
 * `code`-discriminated `TransportError` union plus the DTOs the oRPC layer
 * returns. Mirrored from backend `src/transport/transport.ts`; parity enforced
 * at compile time by `apps/server/src/test/contracts-parity.ts`.
 */

import type {
  CooldownState,
  EvolutionEventRow,
  ProfileMemoryScope,
  ScheduledTaskSummary,
  ToolSet,
} from "./domain.js";
import type {
  AutoRecallMode,
  CodingAutoapproveMode,
  FollowUpKind,
  McpServerApprovalStatus,
  McpTransportKind,
  PipelineRunStatus,
  SkillDraftStatus,
  SkillRiskTier,
  SkillTier,
  VoiceMode,
} from "./enums.js";

export type TransportError =
  | { code: "session_not_found"; sessionId: string }
  | { code: "session_closed"; sessionId: string }
  | { code: "identity_rejected" }
  | { code: "conversation_not_found" }
  | { code: "profile_not_found" }
  | { code: "profile_in_use" }
  | { code: "profile_name_taken" }
  | { code: "profile_class_in_use"; assigned: string[]; scoped: string[] }
  | { code: "profile_class_restricted"; name: string }
  | {
      code: "profile_class_unrestrict_unconfirmed";
      name: string;
    }
  | { code: "profile_class_named_in_scope"; name: string; profiles: string[] }
  | { code: "profile_class_has_blocks"; keys: string[] }
  | { code: "profile_class_not_found"; name: string }
  | { code: "profile_class_name_taken"; name: string }
  | { code: "unknown_profile_class"; name: string }
  | { code: "compartment_cap_exceeded"; limit: number; current: number }
  | { code: "compartment_name_taken"; name: string }
  | { code: "compartment_name_reserved"; name: string }
  | { code: "compartment_name_invalid"; name: string }
  | { code: "compartment_not_found"; name: string }
  | { code: "compartment_unknown"; name: string }
  | { code: "profile_class_name_invalid"; name: string }
  | { code: "model_unavailable"; model: string }
  | { code: "private_profile_conversation" }
  | { code: "restricted_conversation" }
  | { code: "alias_taken" }
  | { code: "operation_not_permitted" }
  | { code: "access_denied"; reason: string }
  | { code: "repo_not_found"; name: string }
  | { code: "repo_name_taken"; name: string }
  | { code: "repo_in_use"; name: string; activeTasks: number }
  | { code: "repo_invalid_input"; field: string; reason: string }
  | { code: "repo_clone_failed"; reason: string }
  | { code: "repo_local_path_exists"; path: string }
  | { code: "github_identity_unavailable"; reason: string }
  | { code: "sandbox_disabled" }
  | { code: "task_not_found"; taskId: string }
  | { code: "task_already_approved"; taskId: string }
  | { code: "task_not_pending_approval"; taskId: string; status: string }
  | { code: "task_already_terminal"; taskId: string; status: string }
  | { code: "skills_disabled" }
  | { code: "skill_not_found"; name: string }
  | { code: "skill_id_not_found"; skillId: string }
  | { code: "skill_no_live_deploy"; name: string }
  | { code: "skill_deploy_not_found"; pendingId: string }
  | { code: "skill_deploy_not_pending"; pendingId: string; status: string }
  | { code: "skill_deploy_register_failed"; pendingId: string; reason: string }
  /** More than one message shows, so it is approved on the server. */
  | { code: "skill_deploy_too_long"; deployId: string; skillName: string; gitSha: string }
  /** A Roll back tap on a deploy whose version a later deploy, or a rollback to another version, replaced. */
  | { code: "skill_deploy_superseded"; deployId: string }
  | { code: "skill_rollback_failed"; deployId: string; reason: string }
  | { code: "skill_draft_not_found"; draftId: string }
  | { code: "skill_draft_none_open"; name: string }
  /** The card is of a park the draft has left. */
  | { code: "skill_draft_moved_on"; status: SkillDraftStatus }
  | { code: "skill_draft_no_retry" }
  | { code: "skill_draft_deploy_pending" }
  | { code: "pipelines_disabled" }
  | { code: "pipeline_not_found" }
  /** Another version was defined since the preview, or it would read differently now. */
  | { code: "pipeline_preview_outdated"; name: string }
  | { code: "pipeline_run_not_found"; runId: string }
  | { code: "pipeline_gate_not_pending"; runId: string; status: PipelineRunStatus }
  | { code: "mcp_disabled" }
  | { code: "mcp_server_not_found"; serverId: string }
  | { code: "mcp_server_name_taken"; name: string }
  | { code: "mcp_invalid_config"; reason: string }
  | { code: "mcp_tool_not_found"; serverId: string; toolName: string }
  | { code: "mcp_tool_changed"; toolName: string }
  | { code: "mcp_tool_change_too_long"; serverName: string; toolName: string }
  | { code: "mcp_tool_removed" }
  | { code: "mcp_untrusted_stdio"; name: string }
  | { code: "mcp_connection_failed"; serverId: string; reason: string }
  | { code: "schedule_not_found"; id: string }
  | { code: "schedule_id_malformed"; id: string }
  | { code: "schedule_already_fired"; id: string }
  | { code: "schedule_exhausted"; id: string }
  | { code: "evolution_unavailable" }
  | { code: "compaction_unavailable" }
  | { code: "compaction_failed"; reason: string | null };

export interface ProfileInput {
  name: string;
  basePrompt: string;
  model: string;
  toolSet: ToolSet;
  memoryScope?: ProfileMemoryScope | null;
  streamChunkChars?: number;
  streamEdits?: boolean;
  codingAutoapproveMode?: CodingAutoapproveMode;
}

export interface RepoSummary {
  id: string;
  name: string;
  localPath: string;
  defaultBranch: string;
  remoteUrl: string;
  verifyCommand: string;
}

export interface RepoInput {
  name: string;
  localPath: string;
  remoteUrl: string;
  defaultBranch?: string;
  verifyCommand?: string;
  identityName?: string;
}

export interface RepoCloneAndAddInput {
  name: string;
  remoteUrl: string;
  defaultBranch?: string;
  verifyCommand?: string;
  identityName?: string;
}

export interface CurrentConversation {
  conversationId: string;
  profileId: string;
  profileName: string;
  model: string;
  voiceMode: VoiceMode | null;
  profileVoiceMode: VoiceMode;
}

export interface ConversationStatusSummary {
  conversationId: string;
  alias: string | undefined;
  cooldownState: CooldownState | null;
  createdAt: Date;
  lastMessageAt: Date | null;
  messageCount: number;
  profile: {
    id: string;
    name: string;
    model: string;
    toolCount: number;
    autoRecall: AutoRecallMode;
    memoryScope: ProfileMemoryScope | null;
    profileClass: string | null;
    voiceMode: VoiceMode;
  };
  voiceMode: VoiceMode | null;
  lastTurn: { inputTokens: number | null; outputTokens: number } | null;
  contextBudget: number | null;
  steeringRulesCount: number;
  mcp: {
    enabledServers: number;
    approvedTools: number;
    toolBudget: number;
  } | null;
}

export interface SkillListEntry {
  name: string;
  tier: SkillTier;
  riskTier: SkillRiskTier;
  disabled: boolean;
  gitSha: string;
  /**
   * The skill's deploy awaiting approval, or null when none is pending.
   * `priorGitSha` is the live version it would replace; null for a first deploy.
   */
  pendingDeploy: { id: string; gitSha: string; priorGitSha: string | null } | null;
}

/**
 * UI-facing projection of an MCP server for the admin table. A flat `transport`
 * kind replaces the full `McpServerConfig` union so command/url/header
 * value-sources (which can name secrets) never cross to the client.
 */
export interface McpServerSummary {
  id: string;
  name: string;
  transport: McpTransportKind;
  enabled: boolean;
  approvalStatus: McpServerApprovalStatus;
  toolCount: number;
  approvedToolCount: number;
  lastConnectedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
}

export type ScheduledTaskAdminEntry = ScheduledTaskSummary;

export type EvolutionEventEntry = Omit<EvolutionEventRow, "userId">;

export type TriggerReflectionOutcome =
  | { status: "no_session" }
  | {
      status: "skipped";
      reason: "conversation_not_found" | "profile_not_found" | "private_profile" | "nothing_new";
    }
  | {
      status: "processed";
      eventId: string;
      ruleChanges: {
        extracted: number;
        reinforced: number;
        promoted: number;
        retired: number;
        reset: number;
      };
      memoryCount: number;
      drained: number;
      /** Staged rows a `memory`-category rule forbade. */
      withheld: number;
      /** Turns whose memories were held for a user's memory rule the profile can't see. */
      skippedForUnseenRules: number;
      /** Staged rows left pending for a first-party fire. */
      deferredToFirstParty: number;
      /** Staged rows whose classification failed, left pending. */
      unclassified: number;
      /** Turns this fire left to read; null when they couldn't be listed. */
      turnsLeft: number | null;
      /** What reads them next. */
      followUp: FollowUpKind;
      /** False when that follow-up couldn't be sent, so nothing reads them until the next idle fire. */
      followUpSent: boolean;
    };
