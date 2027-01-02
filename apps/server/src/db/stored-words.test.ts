/**
 * Every text and JSON column, and what guards the words it may hold
 * (.agents/rules/access-labels.md): a new one fails here until it has an entry.
 * An entry states the guard; the tests of its writers and readers prove it.
 */

import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as R from "remeda";
import { describe, expect, it } from "vitest";
import * as schemas from "./schemas.js";

/** What users, agents, skills, tasks and tool servers said or wrote, by what decides who reads it. */
const WORDS = {
  /** The row's own label, the column named, says whose words they are. */
  label: {
    origin: [
      "coding_tasks.failure_detail",
      // Also published in the task's commit or pull request, to whoever reads the repository.
      "coding_tasks.goal",
      "messages.content",
      "notices.subject",
      "notices.text",
      "pending_memories.content",
      "pending_memories.context",
      "scheduled_tasks.prompt",
      // Learned from a conversation; a rule the user or the owner set has no label.
      "steering_rules.rule",
    ],
    profile_class: ["core_memory_blocks.content", "core_memory_blocks.key"],
  },
  /** Read only for the conversation, chat, turn or run the row belongs to. */
  conversation: [
    "boundary_pending.buffered_inbounds",
    "conversation_summaries.summary",
    "inbound_messages.content",
    "pipeline_runs.failure_detail",
    "pipeline_runs.gate_resolution",
    "pipeline_runs.stage_checkpoint",
    "pipeline_runs.stage_outputs",
    "skill_runs.error",
    "skill_runs.inputs",
    "skill_runs.output",
    "system_prompt_snapshots.rendered",
    "turn_contexts.context",
    "turn_contexts.rendered",
    "turn_inputs.inputs",
    "turn_iterations.apology",
    "turn_iterations.outcome",
    "turn_observations.extraction",
    "turn_tool_results.outcome",
  ],
  /** Read by the Direct client it was sent to, at any of the client's addresses. */
  client: ["direct_replies.images", "direct_replies.text", "direct_replies.voice"],
  /** As `owner`, and published in the task's commit or pull request, to whoever reads the repository. */
  published: ["coding_tasks.plan", "coding_tasks.verify_output"],
  /**
   * An MCP server's words. The owner reads both versions to approve a tool; each
   * profile offered the tool reads the approved schema, no other. The owner reads
   * its last error, and so does each call of its tools while it is unhealthy.
   */
  server: [
    "mcp_server_tools.approved_snapshot",
    "mcp_server_tools.schema_snapshot",
    "mcp_servers.last_error",
  ],
  /**
   * Shown to the owner, and to the task or run that wrote it; a failed skill
   * draft's, to its next task too. No profile's turn reads it.
   */
  owner: [
    "aliases.alias",
    "coding_tasks.pr_metadata",
    "coding_tasks.presubmit_verdict",
    "coding_tasks.seed",
    "coding_tasks.verify_findings",
    "evolution_events.payload",
    "skill_context_calls.error",
    "skill_context_calls.target",
    "skill_deploys.classifier_log",
    "skill_egress.origin",
    "skill_egress.path",
    "turn_observations.failure_message",
  ],
  /** Every profile reads it, whatever class wrote it (design/memory.md → What the labels don't cover). */
  shared: [
    "pipeline_definitions.compiled",
    "pipeline_definitions.name",
    "pipeline_definitions.source_text",
    "skill_deploys.schemas",
    "skill_drafts.skill_name",
    "skill_drafts.spec",
    "skill_drafts.state",
    "skills.effects",
    "skills.inputs",
    "skills.name",
    "skills.outputs",
    "steering_rules.quote",
  ],
};

/** Ids, state, measurements, and settings and names the owner gave: nobody's words. */
const NO_WORDS: Record<string, ReadonlyArray<string>> = {
  attachment_originals: ["original_path", "result"],
  boundary_pending: ["platform_address", "platform_user_handle", "prompt_message_id"],
  channel_sessions: ["platform_address"],
  channels: ["credentials", "type"],
  chat_default_profiles: ["platform_address"],
  coding_repos: [
    "default_branch",
    "devcontainer",
    "identity_name",
    "local_path",
    "name",
    "remote_url",
    "verify_command",
    "verify_install_command",
  ],
  coding_tasks: [
    "claimed_by_run_id",
    "idempotency_key",
    "published_commit",
    "resource_usage",
    "session_id",
    "trigger_ref",
    "worktree_assignment",
  ],
  cogmo_instances: ["host"],
  connectors: ["name", "token_hash"],
  containers: ["docker_id", "image", "labels", "resource_limits"],
  conversation_summaries: ["model"],
  conversations: ["cooldown_state"],
  custom_compartments: ["description", "name"],
  direct_clients: ["name", "token_hash"],
  direct_replies: ["platform_address"],
  egress_ca_generations: ["secret_name"],
  evolution_events: ["run_id"],
  image_models: ["capabilities", "description", "model_string", "name"],
  image_providers: ["attrs", "base_url", "name"],
  inbound_messages: ["idempotency_key"],
  llm_providers: ["attrs", "base_url", "name"],
  mcp_server_tools: ["schema_hash", "tool_name"],
  mcp_servers: ["config", "name"],
  messages: ["model", "transcript_head"],
  model_catalogs: ["entries"],
  model_providers: ["extra_body", "model"],
  notices: ["key"],
  orchestration_cutovers: ["namespace_id"],
  owed_events: ["event", "event_id", "refusal_issues"],
  pending_memories: ["skill_name"],
  pipeline_runs: ["current_stage", "idempotency_key"],
  profile_classes: ["description", "name"],
  profiles: [
    "base_prompt",
    "extraction_model",
    "memory_scope",
    "model",
    "name",
    "profile_class",
    "summarization_model",
    "tool_set",
  ],
  reply_deliveries: ["owner_workflow_id"],
  sandbox_objects: ["docker_id", "labels"],
  scheduled_tasks: ["idempotency_key"],
  schedules: ["cron", "lateness", "timezone"],
  secrets: ["ciphertext", "description", "name", "nonce"],
  skill_context_calls: ["method"],
  skill_deploys: ["git_sha", "prior_git_sha", "restores_git_sha", "reviewed_git_sha"],
  skill_drafts: ["channel_type", "idempotency_key", "platform_address"],
  skill_egress: ["bindings", "method"],
  skill_register_sessions: ["skill_name", "tip_sha"],
  skill_runs: ["git_sha", "idempotency_key", "resource_usage"],
  skills: ["git_sha", "lockfile_hash"],
  skills_repo_layout: ["layout_commit_sha"],
  skills_repo_mirror: ["local_sha", "pushed_sha"],
  steering_rules: ["category", "channel_type"],
  sub_agents: ["description", "model", "name", "system_prompt"],
  system_prompt_snapshots: ["config_digest"],
  turn_tool_results: ["tool_name", "tool_use_id"],
  turns: ["execution_key", "interrupt_wake_id", "probed_cooldown_epoch"],
  user_identities: ["platform_handle"],
  voice_config: ["stt_base_url", "stt_model", "tts_base_url", "tts_model", "tts_voice"],
  web_sessions: ["token_hash"],
};

const tables = Object.values(schemas)
  .filter((value) => is(value, PgTable))
  .map((table) => getTableConfig(table));

const HOLDS_TEXT = /^(text|varchar|char|json)/;

const tableOf = (entry: string): string => entry.slice(0, entry.indexOf("."));

describe("stored words", () => {
  it("every text and JSON column has one entry", () => {
    const labels = Object.entries(WORDS.label).flatMap(([label, entries]) =>
      entries.map((entry) => `${tableOf(entry)}.${label}`),
    );
    const stored = tables.flatMap(({ name, columns }) =>
      columns
        .filter((column) => HOLDS_TEXT.test(column.getSQLType()))
        .map((column) => `${name}.${column.name}`)
        .filter((column) => !labels.includes(column)),
    );
    const { label, ...others } = WORDS;
    const entries = [
      ...Object.values(label).flat(),
      ...Object.values(others).flat(),
      ...Object.entries(NO_WORDS).flatMap(([table, columns]) =>
        columns.map((column) => `${table}.${column}`),
      ),
    ];

    expect(R.sortBy(entries, R.identity())).toEqual(R.sortBy(stored, R.identity()));
  });

  it("a labelled column's table has the label", () => {
    const columnsOf = new Map(
      tables.map(({ name, columns }) => [name, columns.map((column) => column.name)]),
    );
    for (const [label, entries] of Object.entries(WORDS.label)) {
      for (const entry of entries) {
        expect(columnsOf.get(tableOf(entry)), entry).toContain(label);
      }
    }
  });
});
