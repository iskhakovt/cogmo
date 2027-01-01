import { z } from "zod";
import { PIPELINE_RUN_STATUSES, SKILL_DRAFT_STATUSES } from "./enums.js";
import type { TransportError } from "./transport.js";

/**
 * Runtime mirror of the `TransportError` discriminated union, carried as the
 * `data` of the single generic oRPC `TRANSPORT_ERROR` so the typed client
 * re-narrows on `code`. The `_ErrorParity` assert below fails typecheck if this
 * drifts from the TS union; representative-variant parse tests live in
 * `apps/server/src/web/transport-error-schema.test.ts`.
 */
export const TransportErrorSchema = z.discriminatedUnion("code", [
  z.object({ code: z.literal("session_not_found"), sessionId: z.string() }),
  z.object({ code: z.literal("session_closed"), sessionId: z.string() }),
  z.object({ code: z.literal("identity_rejected") }),
  z.object({ code: z.literal("conversation_not_found") }),
  z.object({ code: z.literal("profile_not_found") }),
  z.object({ code: z.literal("profile_in_use") }),
  z.object({ code: z.literal("profile_name_taken") }),
  z.object({
    code: z.literal("profile_class_in_use"),
    assigned: z.array(z.string()),
    scoped: z.array(z.string()),
  }),
  z.object({ code: z.literal("profile_class_restricted"), name: z.string() }),
  z.object({
    code: z.literal("profile_class_unrestrict_unconfirmed"),
    name: z.string(),
  }),
  z.object({
    code: z.literal("profile_class_named_in_scope"),
    name: z.string(),
    profiles: z.array(z.string()),
  }),
  z.object({ code: z.literal("profile_class_has_blocks"), keys: z.array(z.string()) }),
  z.object({ code: z.literal("profile_class_not_found"), name: z.string() }),
  z.object({ code: z.literal("profile_class_name_taken"), name: z.string() }),
  z.object({ code: z.literal("unknown_profile_class"), name: z.string() }),
  z.object({ code: z.literal("compartment_cap_exceeded"), limit: z.number(), current: z.number() }),
  z.object({ code: z.literal("compartment_name_taken"), name: z.string() }),
  z.object({ code: z.literal("compartment_name_reserved"), name: z.string() }),
  z.object({ code: z.literal("compartment_name_invalid"), name: z.string() }),
  z.object({ code: z.literal("compartment_not_found"), name: z.string() }),
  z.object({ code: z.literal("compartment_unknown"), name: z.string() }),
  z.object({ code: z.literal("profile_class_name_invalid"), name: z.string() }),
  z.object({ code: z.literal("model_unavailable"), model: z.string() }),
  z.object({ code: z.literal("private_profile_conversation") }),
  z.object({ code: z.literal("restricted_conversation") }),
  z.object({ code: z.literal("alias_taken") }),
  z.object({ code: z.literal("operation_not_permitted") }),
  z.object({ code: z.literal("access_denied"), reason: z.string() }),
  z.object({ code: z.literal("repo_not_found"), name: z.string() }),
  z.object({ code: z.literal("repo_name_taken"), name: z.string() }),
  z.object({ code: z.literal("repo_in_use"), name: z.string(), activeTasks: z.number() }),
  z.object({ code: z.literal("repo_invalid_input"), field: z.string(), reason: z.string() }),
  z.object({ code: z.literal("repo_clone_failed"), reason: z.string() }),
  z.object({ code: z.literal("repo_local_path_exists"), path: z.string() }),
  z.object({ code: z.literal("github_identity_unavailable"), reason: z.string() }),
  z.object({ code: z.literal("sandbox_disabled") }),
  z.object({ code: z.literal("task_not_found"), taskId: z.string() }),
  z.object({ code: z.literal("task_already_approved"), taskId: z.string() }),
  z.object({
    code: z.literal("task_not_pending_approval"),
    taskId: z.string(),
    status: z.string(),
  }),
  z.object({ code: z.literal("task_already_terminal"), taskId: z.string(), status: z.string() }),
  z.object({ code: z.literal("skills_disabled") }),
  z.object({ code: z.literal("skill_not_found"), name: z.string() }),
  z.object({ code: z.literal("skill_id_not_found"), skillId: z.string() }),
  z.object({ code: z.literal("skill_no_live_deploy"), name: z.string() }),
  z.object({ code: z.literal("skill_deploy_not_found"), pendingId: z.string() }),
  z.object({
    code: z.literal("skill_deploy_not_pending"),
    pendingId: z.string(),
    status: z.string(),
  }),
  z.object({
    code: z.literal("skill_deploy_register_failed"),
    pendingId: z.string(),
    reason: z.string(),
  }),
  z.object({ code: z.literal("skill_deploy_superseded"), deployId: z.string() }),
  z.object({
    code: z.literal("skill_rollback_failed"),
    deployId: z.string(),
    reason: z.string(),
  }),
  z.object({ code: z.literal("skill_draft_not_found"), draftId: z.string() }),
  z.object({ code: z.literal("skill_draft_none_open"), name: z.string() }),
  z.object({ code: z.literal("skill_draft_moved_on"), status: z.enum(SKILL_DRAFT_STATUSES) }),
  z.object({ code: z.literal("skill_draft_no_retry") }),
  z.object({ code: z.literal("skill_draft_deploy_pending") }),
  z.object({ code: z.literal("pipelines_disabled") }),
  z.object({ code: z.literal("pipeline_not_found") }),
  z.object({ code: z.literal("pipeline_preview_outdated"), name: z.string() }),
  z.object({ code: z.literal("pipeline_run_not_found"), runId: z.string() }),
  z.object({
    code: z.literal("pipeline_gate_not_pending"),
    runId: z.string(),
    status: z.enum(PIPELINE_RUN_STATUSES),
  }),
  z.object({ code: z.literal("mcp_disabled") }),
  z.object({ code: z.literal("mcp_server_not_found"), serverId: z.string() }),
  z.object({ code: z.literal("mcp_server_name_taken"), name: z.string() }),
  z.object({ code: z.literal("mcp_invalid_config"), reason: z.string() }),
  z.object({ code: z.literal("mcp_tool_not_found"), serverId: z.string(), toolName: z.string() }),
  z.object({ code: z.literal("mcp_tool_changed"), toolName: z.string() }),
  z.object({
    code: z.literal("mcp_tool_change_too_long"),
    serverName: z.string(),
    toolName: z.string(),
  }),
  z.object({ code: z.literal("mcp_tool_removed") }),
  z.object({
    code: z.literal("skill_deploy_too_long"),
    deployId: z.string(),
    skillName: z.string(),
    gitSha: z.string(),
  }),
  z.object({ code: z.literal("mcp_untrusted_stdio"), name: z.string() }),
  z.object({ code: z.literal("mcp_connection_failed"), serverId: z.string(), reason: z.string() }),
  z.object({ code: z.literal("schedule_not_found"), id: z.string() }),
  z.object({ code: z.literal("schedule_id_malformed"), id: z.string() }),
  z.object({ code: z.literal("schedule_already_fired"), id: z.string() }),
  z.object({ code: z.literal("schedule_exhausted"), id: z.string() }),
  z.object({ code: z.literal("evolution_unavailable") }),
  z.object({ code: z.literal("compaction_unavailable") }),
  z.object({ code: z.literal("compaction_failed"), reason: z.string().nullable() }),
]);

// Compile-time parity: the Zod schema and the TS union must be mutually
// assignable. A new/renamed variant or field on either side fails typecheck.
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
type _ErrorParity = Assert<Mutual<TransportError, z.infer<typeof TransportErrorSchema>>>;
