import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { loadCodingSandboxEnv } from "./auth.js";
import { checkTaskCredentials } from "./check-task-credentials.js";
import type { CodingStore } from "./store/index.js";

const ARGS = { taskId: "task-1", token: "coding-task-start-x@run-1", phase: "plan" } as const;

function deps(load: typeof loadCodingSandboxEnv) {
  const store = mock<CodingStore>();
  store.failTaskIfOwned.mockResolvedValue({ kind: "failed" });
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  return {
    runInTx: fakeRunInTx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    secretsStore: mock<SecretsStore>(),
    loadCodingSandboxEnv: load,
  };
}

describe("checkTaskCredentials", () => {
  it("passes a present token, writing nothing", async () => {
    const d = deps(async () => ok({ CLAUDE_CODE_OAUTH_TOKEN: "t" }));

    expect((await checkTaskCredentials(d, ARGS))._unsafeUnwrap()).toBe("present");
    expect(d.store.failTaskIfOwned).not.toHaveBeenCalled();
  });

  it("records a missing token as credentials_unavailable under the token", async () => {
    const d = deps(async () => err({ kind: "missing_oauth_token", message: "set the token" }));

    expect((await checkTaskCredentials(d, ARGS))._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "credentials_unavailable",
    });
    expect(d.store.failTaskIfOwned).toHaveBeenCalledWith(
      expect.anything(),
      ARGS.taskId,
      ARGS.token,
      { reason: "credentials_unavailable", detail: "set the token" },
    );
  });
});
