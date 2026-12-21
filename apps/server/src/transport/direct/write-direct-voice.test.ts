import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { mockAttachmentStore, mockTransportStore } from "../../test/factories.js";
import type { DirectReplyAppend, DirectReplyProbe } from "../store/index.js";
import { DirectAppendQueue } from "./append-queue.js";
import { createDirectFeedStore } from "./feed-store.js";
import { DirectReplySignal } from "./reply-signal.js";
import { type WriteDirectVoiceDeps, writeDirectVoice } from "./write-direct-voice.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const CLIENT_ID = "0193e3c4-1d2a-7b3c-8d4e-5f6a7b8c9d0e";
const SESSION = `${CLIENT_ID}/main`;
const VOICE = { messageId: "m-1", audio: Buffer.from("ogg"), mediaType: "audio/ogg" };

function setup(probe: DirectReplyProbe) {
  const order: string[] = [];
  const signal = new DirectReplySignal();
  vi.spyOn(signal, "notify").mockImplementation(() => order.push("notify"));
  const transportStore = mockTransportStore({
    appendDirectReply: vi.fn(async (): Promise<DirectReplyAppend> => {
      order.push("append");
      return { kind: "appended", position: 1 };
    }),
    probeDirectReply: vi.fn(async (): Promise<DirectReplyProbe> => {
      order.push("probe");
      return probe;
    }),
  });
  const attachments = mockAttachmentStore({
    put: vi.fn(async (stem: string) => {
      order.push("put");
      return `${stem}.ogg`;
    }),
  });
  const deps: WriteDirectVoiceDeps = {
    feed: createDirectFeedStore({ runInTx: fakeRunInTx, transportStore }),
    attachments,
    appendQueue: new DirectAppendQueue(),
    signal,
  };
  return { deps, order, transportStore, attachments };
}

describe("writeDirectVoice", () => {
  it("reads for the entry, uploads under the message's key, then inserts the entry naming it", async () => {
    const { deps, order, transportStore, attachments } = setup({ kind: "absent" });

    expect(await writeDirectVoice(deps, { platformAddress: SESSION, voice: VOICE })).toEqual({
      kind: "appended",
      position: 1,
    });

    expect(order).toEqual(["probe", "put", "append", "notify"]);
    const stem = `direct-voice/m-1/${createHash("sha256").update(SESSION).digest("hex")}`;
    expect(attachments.put).toHaveBeenCalledWith(stem, VOICE.audio, "audio/ogg");
    expect(transportStore.appendDirectReply).toHaveBeenCalledWith(expect.anything(), {
      clientId: CLIENT_ID,
      platformAddress: SESSION,
      kind: "voice",
      messageId: "m-1",
      voice: { key: `${stem}.ogg`, mediaType: "audio/ogg" },
    });
  });

  it("reads for the session's own entry and uploads each of a client's addresses under its own key", async () => {
    const { deps, transportStore, attachments } = setup({ kind: "absent" });
    const work = `${CLIENT_ID}/work`;

    await writeDirectVoice(deps, { platformAddress: SESSION, voice: VOICE });
    await writeDirectVoice(deps, { platformAddress: work, voice: VOICE });

    expect(transportStore.probeDirectReply).toHaveBeenLastCalledWith(expect.anything(), {
      clientId: CLIENT_ID,
      platformAddress: work,
      messageId: "m-1",
      kind: "voice",
    });
    const [main, other] = vi.mocked(attachments.put).mock.calls.map(([stem]) => stem);
    expect(main).toMatch(/^direct-voice\/m-1\//);
    expect(other).toMatch(/^direct-voice\/m-1\//);
    expect(main).not.toBe(other);
  });

  it.each([
    { kind: "exists" as const },
    { kind: "revoked" as const },
    { kind: "no_client" as const },
  ])("returns $kind from the read, uploading and inserting nothing", async (probe) => {
    const { deps, order } = setup(probe);

    expect(await writeDirectVoice(deps, { platformAddress: SESSION, voice: VOICE })).toEqual(probe);
    expect(order).toEqual(["probe"]);
  });

  it("throws a failed probe's error without the address or the statement's parameters", async () => {
    const { deps, transportStore } = setup({ kind: "absent" });
    const address = `${CLIENT_ID}/a private address`;
    vi.mocked(transportStore.probeDirectReply).mockRejectedValue(
      Object.assign(new Error(`Failed query: select\nparams: ${CLIENT_ID},${address},m-1,voice`), {
        query: 'select "id" from "direct_replies"',
        params: [CLIENT_ID, address, "m-1", "voice"],
        cause: Object.assign(new Error("canceling statement due to statement timeout"), {
          code: "57014",
        }),
      }),
    );

    const thrown = await writeDirectVoice(deps, { platformAddress: address, voice: VOICE }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(Error);
    const carried = JSON.stringify(thrown, [
      "message",
      "stack",
      "cause",
      "name",
      "code",
      "params",
      "query",
    ]);
    expect(carried).not.toContain("a private address");
    expect(carried).not.toContain(CLIENT_ID);
    expect(carried).not.toContain("params");
    expect(thrown).toMatchObject({ cause: { code: "57014" } });
  });

  it("throws when the upload fails, inserting nothing, so the delivery's step retries", async () => {
    const { deps, order, attachments } = setup({ kind: "absent" });
    vi.mocked(attachments.put).mockRejectedValue(new Error("bucket unreachable"));

    await expect(
      writeDirectVoice(deps, { platformAddress: SESSION, voice: VOICE }),
    ).rejects.toThrow("bucket unreachable");
    expect(order).toEqual(["probe"]);
  });
});
