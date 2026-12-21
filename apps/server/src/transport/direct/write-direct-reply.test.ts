import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { mockTransportStore } from "../../test/factories.js";
import type { DirectReplyAppend } from "../store/index.js";
import type { AppendDirectReplyDeps } from "./append-direct-reply.js";
import { DirectAppendQueue } from "./append-queue.js";
import { createDirectFeedStore } from "./feed-store.js";
import { DirectReplySignal } from "./reply-signal.js";
import { writeDirectReply } from "./write-direct-reply.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const CLIENT_ID = "0193e3c4-1d2a-7b3c-8d4e-5f6a7b8c9d0e";
const SESSION = `${CLIENT_ID}/main`;

function setup(appended: DirectReplyAppend) {
  const order: string[] = [];
  const signal = new DirectReplySignal();
  const notify = vi.spyOn(signal, "notify").mockImplementation(() => order.push("notify"));
  const transportStore = mockTransportStore({
    appendDirectReply: vi.fn(async (): Promise<DirectReplyAppend> => {
      order.push("append");
      return appended;
    }),
  });
  const deps: AppendDirectReplyDeps = {
    feed: createDirectFeedStore({ runInTx: fakeRunInTx, transportStore }),
    appendQueue: new DirectAppendQueue(),
    signal,
  };
  return { deps, order, notify, transportStore };
}

/** Drizzle's statement error: it quotes the statement's bound parameters in its message, `params` and stack. */
function statementError(params: ReadonlyArray<string>): Error {
  return Object.assign(
    new Error(`Failed query: insert into "direct_replies"\nparams: ${params.join(",")}`),
    {
      query: 'insert into "direct_replies"',
      params,
      cause: Object.assign(new Error("violates foreign key constraint"), {
        code: "23503",
        constraint_name: "direct_replies_message_id_messages_id_fk",
      }),
    },
  );
}

describe("writeDirectReply", () => {
  it("appends the entry for the session's client, then wakes its polls", async () => {
    const { deps, order, notify, transportStore } = setup({ kind: "appended", position: 1 });

    const written = await writeDirectReply(deps, {
      platformAddress: SESSION,
      reply: { kind: "reply", messageId: "m-1", text: "hi", images: [] },
    });

    expect(written).toEqual({ kind: "appended", position: 1 });
    expect(transportStore.appendDirectReply).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      clientId: CLIENT_ID,
      platformAddress: SESSION,
      kind: "reply",
      messageId: "m-1",
      text: "hi",
      images: [],
    });
    expect(order).toEqual(["append", "notify"]);
    expect(notify).toHaveBeenCalledWith(CLIENT_ID);
  });

  it.each([
    { kind: "exists" as const },
    { kind: "revoked" as const },
    { kind: "no_client" as const },
  ])("wakes no poll when the append answers $kind", async (appended) => {
    const { deps, notify } = setup(appended);

    expect(
      await writeDirectReply(deps, {
        platformAddress: SESSION,
        reply: { kind: "notice", text: "x" },
      }),
    ).toEqual(appended);
    expect(notify).not.toHaveBeenCalled();
  });

  it("throws for a session that is no client's", async () => {
    const { deps } = setup({ kind: "appended", position: 1 });

    await expect(
      writeDirectReply(deps, {
        platformAddress: "console-0",
        reply: { kind: "notice", text: "x" },
      }),
    ).rejects.toThrow("no client's");
  });

  it("throws a failed write's error without the entry's text or address, keeping its SQLSTATE", async () => {
    const { deps, transportStore, notify } = setup({ kind: "appended", position: 1 });
    vi.mocked(transportStore.appendDirectReply).mockRejectedValue(
      statementError(["secret notice text", SESSION]),
    );

    const thrown = await writeDirectReply(deps, {
      platformAddress: SESSION,
      reply: { kind: "notice", text: "secret notice text" },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(Error);
    const logged = JSON.stringify(thrown, ["message", "stack", "cause", "name", "code", "params"]);
    expect(logged).not.toContain("secret notice text");
    expect(logged).not.toContain(CLIENT_ID);
    expect(thrown instanceof Error ? thrown.stack : "").not.toContain("secret notice text");
    expect(thrown).toMatchObject({ cause: { code: "23503" } });
    expect(notify).not.toHaveBeenCalled();
  });

  it("runs a client's appends one at a time, in the order they were written", async () => {
    const { deps, transportStore } = setup({ kind: "appended", position: 1 });
    const running: string[] = [];
    let open = 0;
    let most = 0;
    vi.mocked(transportStore.appendDirectReply).mockImplementation(async (_tx, entry) => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running.push(entry.kind === "notice" ? entry.text : entry.kind);
      open -= 1;
      return { kind: "appended", position: running.length };
    });

    await Promise.all(
      ["a", "b", "c"].map((text) =>
        writeDirectReply(deps, { platformAddress: SESSION, reply: { kind: "notice", text } }),
      ),
    );

    expect(most).toBe(1);
    expect(running).toEqual(["a", "b", "c"]);
  });
});
