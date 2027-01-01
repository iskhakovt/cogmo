import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { MemoryOrigin } from "../memory-tags.js";
import { admitCodingTask } from "./admit-coding-task.js";
import type { CodingStore, CodingTaskStatus } from "./store/index.js";

const log = logger.child({ component: "coding.service" });

export interface CodingServiceDeps {
  runInTx: Transactor;
  codingStore: CodingStore;
  /** Where the admission records the task's owed `coding/task/start`, for the plan run. */
  owedEvents: Pick<OwedEventStore, "record">;
  /** Woken once the admission commits, to publish the start. */
  relay: Pick<OwedEventRelay, "wake">;
  /**
   * Whether the sandbox module is initialized. The service itself doesn't
   * touch the sandbox — the plan run does.
   * The flag exists so we can fail fast at delegate time on a dev machine
   * without `SANDBOX_RUNTIME` set, instead of inserting a task that the
   * orchestrator immediately marks as failed.
   */
  sandboxAvailable: boolean;
}

export interface DelegateInput {
  goal: string;
  repoName: string;
  /**
   * Deterministic-per-submission token from the tool call's
   * `ToolCallContext`. Makes the submission recoverable: the tool runs
   * inside an activity, so a crash between this row committing and the
   * activity's result being recorded can re-run the body, and without a key
   * that mints a second task and a second sandbox. Omitted by callers with no
   * retry semantics (CLI, tests).
   */
  idempotencyKey?: string;
}

export type DelegateResult =
  | { taskId: string; status: "queued" }
  /**
   * A prior attempt at this exact submission already inserted the task —
   * same idempotency key. `priorStatus` is where that task has got to, which
   * the caller needs: a `queued` row owes its start, a started one
   * is already running, and a terminal one will never run again. Reporting
   * all three as `queued` would tell the model a failed task is under way.
   */
  | { taskId: string; status: "recovered"; priorStatus: CodingTaskStatus }
  | { taskId: null; status: "rejected"; reason: string };

/**
 * Coding namespace on the per-turn `Service`. `delegate` is a **submit**
 * call: it inserts a `coding_tasks` row in `queued` status with its
 * `coding/task/start` owed in the same transaction, and returns
 * immediately. The plan run picks up the event and drives the task through
 * plan → approval → execute; plan and progress reach the user via the
 * `CodingStreamingRegistry` and Telegram delivery, not via the tool result
 * (`DELEGATE_CODING_GUIDANCE` in `tool.ts` tells the model so). Fast tool
 * return, out-of-band execution, results in later turns — the usual shape
 * for long-running agent tools.
 */
export interface CodingService {
  delegate(input: DelegateInput): Promise<DelegateResult>;
}

/** The turn that delegates. */
export interface DelegatingTurn {
  conversationId: string;
  profileId: string;
  /** Whose words the turn holds. */
  spokenOrigin: (tx: Transaction) => Promise<MemoryOrigin>;
}

export function createCodingService(
  deps: CodingServiceDeps,
  { conversationId, profileId, spokenOrigin }: DelegatingTurn,
): CodingService {
  return {
    async delegate(input: DelegateInput): Promise<DelegateResult> {
      if (!deps.sandboxAvailable) {
        return rejected(
          "Coding delegation is unavailable — the sandbox module is not initialized. " +
            "Set SANDBOX_RUNTIME=runc and restart Cogmo.",
        );
      }

      const repo = await deps.runInTx((tx) => deps.codingStore.getRepoByName(tx, input.repoName));
      if (!repo) {
        // The `skills` row is auto-managed (inserted by `ensureSkillsCodingRepo`
        // on boot once the bare repo has an `origin` configured). Operators
        // hitting "skills not registered" are usually one wizard step away,
        // not in a "no /repo add yet" state — point them at the dedicated
        // CLI rather than the generic registry surface.
        if (input.repoName === "skills") {
          return rejected(
            "Skills repo isn't configured yet. Run `cogmo migrate-skills-remote` " +
              "(or re-run `cogmo setup`) to attach a remote and register the row.",
          );
        }
        return rejected(
          `Repo not registered: ${input.repoName}. Use /repo list to see available repos.`,
        );
      }

      const admit = await deps.runInTx(async (tx) =>
        admitCodingTask(
          tx,
          { store: deps.codingStore, owedEvents: deps.owedEvents },
          {
            repo,
            source: { kind: "user", conversationId, profileId, origin: await spokenOrigin(tx) },
            goal: input.goal,
            idempotencyKey: input.idempotencyKey,
          },
        ),
      );
      if (admit.kind === "rejected") {
        return rejected(
          `Repo "${repo.name}" already has ${admit.active} active task(s) ` +
            `(limit ${repo.maxConcurrentTasks}). Wait for one to finish or cancel it.`,
        );
      }
      const { task, refused } = admit;
      if (refused.length > 0) log.error({ taskId: task.id, refused }, "task-start refused");
      if (task.status === "queued") void deps.relay.wake();
      if (admit.kind === "recovered") {
        log.info(
          { taskId: task.id, priorStatus: task.status, idempotencyKey: input.idempotencyKey },
          "coding task submission recovered — prior attempt already inserted it",
        );
        return { taskId: task.id, status: "recovered", priorStatus: task.status };
      }

      log.info(
        { taskId: task.id, repo: repo.name, conversationId, goal: input.goal },
        "coding task submitted",
      );
      return { taskId: task.id, status: "queued" };
    },
  };
}

function rejected(reason: string): DelegateResult {
  return { taskId: null, status: "rejected", reason };
}
