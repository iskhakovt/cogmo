import type { Result } from "neverthrow";
import type { EventPublisher } from "../temporal/event-publisher.js";
import { announceDeployOutcome } from "./deploy/announce-outcome.js";
import type {
  RequestDraftArgs,
  RequestDraftOutcome,
  RequestDraftRefusal,
} from "./draft/request-draft.js";
import type { RegisterResult, SkillRunner } from "./runner.js";
import type { SkillRunIdentity } from "./store/index.js";

/**
 * Service.skills — the agent-facing surface of {@link SkillRunner}.
 *
 * The full SkillRunner has operator methods (approve, deny, rollback,
 * deregister) that the agent shouldn't call mid-conversation. This namespace
 * exposes only the authoring steps: draft a new skill in the turn's chat, or
 * register a branch with the turn's conversation as the deploy's origin.
 *
 * A deploy is announced in the turn's conversation
 * (`announceDeployOutcome`): a channel posts what went live with a Disable
 * button, or a pending deploy with Approve / Deny. A rejection is not: the
 * model relays it to the user.
 */
export interface SkillsService {
  /** `signal` stops the deploy as `SkillRunner.register`'s does. */
  register(opts: { branch: string; signal?: AbortSignal }): Promise<RegisterResult>;
  /** Asks the owner to approve a new skill's spec, or a new spec for the name's draft. */
  draft(
    request: Omit<RequestDraftArgs, "conversationId">,
  ): Promise<Result<RequestDraftOutcome, DraftSkillRefusal>>;
}

/** Why a skill was not drafted; `private_profile` is `withoutSharedWrites`'. */
export type DraftSkillRefusal = RequestDraftRefusal | { kind: "private_profile" };

export type RequestDraft = (
  args: RequestDraftArgs,
) => Promise<Result<RequestDraftOutcome, RequestDraftRefusal>>;

/**
 * Conversation-scoped — `conversationId` is required so the outcome message
 * reaches the originating chat. Construct one per conversation turn (see
 * `agent/handle-message/chat-turn-service.ts`); the CLI calls
 * `runner.register` directly and skips this layer.
 */
export interface SkillsServiceDeps {
  runner: Pick<SkillRunner, "register">;
  requestDraft: RequestDraft;
  /** Emits the deploy's `skills/deploy/outcome`. */
  publisher: EventPublisher;
  /** Conversation that originated this turn: where the outcome is posted. */
  conversationId: string;
  /** The turn's user and profile: a schedule this service puts live runs as them. */
  origin: SkillRunIdentity;
}

export function createSkillsService(deps: SkillsServiceDeps): SkillsService {
  return {
    async register(opts) {
      const result = await deps.runner.register({
        ...opts,
        origin: { kind: "conversation", ...deps.origin },
      });
      await announceDeployOutcome(
        { publisher: deps.publisher },
        { result, conversationId: deps.conversationId },
      );
      return result;
    },
    draft: (request) => deps.requestDraft({ ...request, conversationId: deps.conversationId }),
  };
}
