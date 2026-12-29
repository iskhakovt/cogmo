import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { CodingStore } from "../../agent/coding/store/index.js";
import { type CronValidationError, validateCron } from "../../agent/scheduling/cron.js";
import type { AgentStore } from "../../agent/store/index.js";
import { isReservedFromSkills } from "../../agent/tool-matchers.js";
import type { Transaction } from "../../db/index.js";
import type { TransportStore, TurnChat } from "../../transport/store/index.js";
import { SKILLS_CODING_REPO_NAME } from "../repo.js";
import type { SkillDraftRow, SkillDraftStatus } from "../store/drafts.js";
import { type DraftEdgeDeps, oweDraftWake } from "./owe-wake.js";
import type { SkillSpec } from "./spec.js";
import { SPEC_PERMISSIONS_MAX_CHARS, specPermissionsLength } from "./spec-permissions.js";

export interface RequestDraftDeps extends DraftEdgeDeps {
  codingStore: Pick<CodingStore, "getRepoByName">;
  agentStore: Pick<AgentStore, "getConversation">;
  transportStore: Pick<TransportStore, "listTurnChats">;
  /** The installation's owner, who alone may ask for a skill. */
  ownerUserId: string;
  /** Whether a coding task has a sandbox to run in. */
  sandboxConfigured: boolean;
  /** The timezone schedules are read in. */
  userTimezone: string;
}

export interface RequestDraftArgs {
  /** Where it was asked for, and the turn that asks. */
  conversationId: string;
  turnId: string;
  spec: SkillSpec;
  /** The tool call's key, which a retry of it repeats. */
  idempotencyKey: string;
}

/** Why no spec card follows; nothing was written. */
export type RequestDraftRefusal =
  /** The conversation is another user's. */
  | { kind: "not_owner" }
  /** A group, or a channel that can't tell its senders apart. */
  | { kind: "channel_identity_shared" }
  | { kind: "name_reserved" }
  | { kind: "schedule_invalid"; reason: CronValidationError }
  /** More permissions than a card can show whole. */
  | { kind: "permissions_too_long"; length: number; max: number }
  | { kind: "sandbox_unconfigured" }
  | { kind: "skills_repo_unconfigured" }
  /** The name went live before: this version drafts new skills only. */
  | { kind: "skill_exists" }
  /** A deploy of the name waits for approval. */
  | { kind: "pending_deploy" }
  /** The name's open draft is past its spec. */
  | { kind: "draft_open"; status: SkillDraftStatus }
  /** The name's draft stopped on an error with its task unsettled: Retry or Abandon comes first. */
  | { kind: "task_unsettled" };

export type RequestDraftOutcome = { kind: "opened" | "revised" | "recovered"; draftId: string };

/**
 * The `draft_skill` call: open a draft at `specifying`, or put a new spec on
 * the name's draft while it waits at `specifying` or `blocked`
 * (design/skill-drafts.md → Transitions). Either owes a new spec card.
 */
export async function requestDraft(
  deps: RequestDraftDeps,
  args: RequestDraftArgs,
): Promise<Result<RequestDraftOutcome, RequestDraftRefusal>> {
  const outcome = await deps.runInTx((tx) => request(tx, deps, args));
  if (outcome.isOk()) void deps.relay.wake();
  return outcome;
}

/**
 * The chat a new draft lives in: the one the turn's newest message came from,
 * once every message is known to be the owner's.
 */
async function ownersChat(
  tx: Transaction,
  deps: RequestDraftDeps,
  { conversationId, turnId }: RequestDraftArgs,
): Promise<Result<TurnChat, RequestDraftRefusal>> {
  const conversation = await deps.agentStore.getConversation(tx, conversationId);
  if (conversation?.userId !== deps.ownerUserId) return err({ kind: "not_owner" });
  const chats = await deps.transportStore.listTurnChats(tx, turnId);
  const [newest] = chats;
  const shared = !conversation.isPrivate || chats.some((chat) => chat.identityMode === "fixed");
  return shared || newest === undefined ? err({ kind: "channel_identity_shared" }) : ok(newest);
}

/** What the spec alone, or the deployment, rules out. */
function unusableSpec(deps: RequestDraftDeps, spec: SkillSpec): RequestDraftRefusal | null {
  const { name, schedule } = spec.manifest;
  if (isReservedFromSkills(name)) return { kind: "name_reserved" };
  if (schedule !== undefined) {
    const valid = validateCron(schedule, deps.userTimezone);
    if (valid.isErr()) return { kind: "schedule_invalid", reason: valid.error };
  }
  const length = specPermissionsLength(spec.manifest);
  if (length > SPEC_PERMISSIONS_MAX_CHARS) {
    return { kind: "permissions_too_long", length, max: SPEC_PERMISSIONS_MAX_CHARS };
  }
  return deps.sandboxConfigured ? null : { kind: "sandbox_unconfigured" };
}

async function request(
  tx: Transaction,
  deps: RequestDraftDeps,
  args: RequestDraftArgs,
): Promise<Result<RequestDraftOutcome, RequestDraftRefusal>> {
  const { spec, idempotencyKey } = args;
  const { name } = spec.manifest;
  // A replay of the call that wrote the spec: its wake was owed with it.
  const prior = await deps.draftStore.getDraftByIdempotencyKey(tx, idempotencyKey);
  if (prior !== undefined) return ok({ kind: "recovered", draftId: prior.id });

  const chat = await ownersChat(tx, deps, args);
  if (chat.isErr()) return err(chat.error);
  const unusable = unusableSpec(deps, spec);
  if (unusable !== null) return err(unusable);
  const repo = await deps.codingStore.getRepoByName(tx, SKILLS_CODING_REPO_NAME);
  if (repo === undefined) return err({ kind: "skills_repo_unconfigured" });
  const open = await deps.draftStore.getOpenDraftByName(tx, name);
  const held = match(await deps.draftStore.findNameHolder(tx, name))
    .returnType<RequestDraftRefusal | null>()
    .with("went_live", () => ({ kind: "skill_exists" }))
    // Its own deploy, which the draft waits on, is no other writer's.
    .with("pending", () =>
      open?.status === "awaiting_approval" ? null : { kind: "pending_deploy" },
    )
    .with(undefined, () => null)
    .exhaustive();
  if (held !== null) return err(held);
  if (open !== undefined) return revise(tx, deps, open, { spec, idempotencyKey });

  const { kind, draft } = await deps.draftStore.insertDraft(tx, {
    ownerUserId: deps.ownerUserId,
    // A revision leaves the draft in its own chat.
    channelType: chat.value.channelType,
    platformAddress: chat.value.platformAddress,
    spec,
    idempotencyKey,
  });
  // Out of reach under REPEATABLE READ, which raises 40001 for a winner this snapshot didn't see.
  if (kind === "taken") return err({ kind: "draft_open", status: draft.status });
  await oweDraftWake(tx, deps, { draftId: draft.id, cause: { kind: "insert" } });
  return ok({ kind: "opened", draftId: draft.id });
}

async function revise(
  tx: Transaction,
  deps: RequestDraftDeps,
  draft: SkillDraftRow,
  revision: { spec: SkillSpec; idempotencyKey: string },
): Promise<Result<RequestDraftOutcome, RequestDraftRefusal>> {
  const refused = match(draft.state)
    .returnType<RequestDraftRefusal | null>()
    .with({ status: "specifying" }, () => null)
    // Its task may still run, and would go on for a spec that was replaced.
    .with({ status: "blocked", retry: { status: "authoring", taskId: P.string } }, () => ({
      kind: "task_unsettled",
    }))
    .with({ status: "blocked" }, () => null)
    .with(
      { status: "authoring" },
      { status: "registering" },
      { status: "awaiting_approval" },
      { status: "live" },
      { status: "abandoned" },
      ({ status }) => ({ kind: "draft_open", status }),
    )
    .exhaustive();
  if (refused !== null) return err(refused);
  const moved = await deps.draftStore.transitionDraft(
    tx,
    draft,
    { state: { status: "specifying", cardPostedAt: null } },
    revision,
  );
  if (moved.kind !== "transitioned") {
    // Read in this snapshot, so a concurrent move raises 40001 instead.
    throw new Error(`draft ${draft.id} changed inside one snapshot`);
  }
  await oweDraftWake(tx, deps, {
    draftId: draft.id,
    cause: { kind: "revise", parkSeq: moved.draft.parkSeq },
  });
  return ok({ kind: "revised", draftId: draft.id });
}
