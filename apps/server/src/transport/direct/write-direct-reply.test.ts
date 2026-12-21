import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { mockAttachmentStore, mockTransportStore } from "../../test/factories.js";
import type { DirectReplyAppend, DirectReplyProbe } from "../store/index.js";
import { DirectReplySignal } from "./reply-signal.js";
import {
  type WriteDirectReplyDeps,
  writeDirectReply,
  writeDirectVoice,
} from "./write-direct-reply.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const CLIENT_ID = "0193e3c4-1d2a-7b3c-8d4e-5f6a7b8c9d0e";
const SESSION = `${CLIENT_ID}/main`;
const VOICE = { messageId: "m-1", audio: Buffer.from("ogg"), mediaType: "audio/ogg" };

function setup(opts: { appended?: DirectReplyAppend; probe?: DirectReplyProbe } = {}) {
  const order: string[] = [];
  const signal = new DirectReplySignal();
  const notify = vi.spyOn(signal, "notify").mockImplementation(() => order.push("notify"));
  const transportStore = mockTransportStore({
    appendDirectReply: vi.fn(async (): Promise<DirectReplyAppend> => {
      order.push("append");
      return opts.appended ?? { kind: "appended", position: 1 };
    }),
    probeDirectReply: vi.fn(async (): Promise<DirectReplyProbe> => {
      order.push("probe");
      return opts.probe ?? { kind: "absent" };
    }),
  });
  const attachments = mockAttachmentStore({
    put: vi.fn(async (stem: string) => {
      order.push("put");
      return `${stem}.ogg`;
    }),
  });
  const deps: WriteDirectReplyDeps = { runInTx: fakeRunInTx, transportStore, attachments, signal };
  return { deps, order, notify, transportStore, attachments };
}

describe("writeDirectReply", () => {
  it("appends the entry for the session's client, then wakes its polls", async () => {
    const { deps, order, notify, transportStore } = setup();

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
    const { deps, notify } = setup({ appended });

    expect(
      await writeDirectReply(deps, {
        platformAddress: SESSION,
        reply: { kind: "notice", text: "x" },
      }),
    ).toEqual(appended);
    expect(notify).not.toHaveBeenCalled();
  });

  it("throws for a session that is no client's", async () => {
    const { deps } = setup();

    await expect(
      writeDirectReply(deps, {
        platformAddress: "console-0",
        reply: { kind: "notice", text: "x" },
      }),
    ).rejects.toThrow("no client's");
  });
});

describe("writeDirectVoice", () => {
  it("reads for the entry, uploads under the message's key, then inserts the entry naming it", async () => {
    const { deps, order, transportStore, attachments } = setup();

    expect(await writeDirectVoice(deps, { platformAddress: SESSION, voice: VOICE })).toEqual({
      kind: "appended",
      position: 1,
    });

    expect(order).toEqual(["probe", "put", "append", "notify"]);
    expect(attachments.put).toHaveBeenCalledWith("direct-voice/m-1", VOICE.audio, "audio/ogg");
    expect(transportStore.appendDirectReply).toHaveBeenCalledWith(expect.anything(), {
      clientId: CLIENT_ID,
      platformAddress: SESSION,
      kind: "voice",
      messageId: "m-1",
      voice: { key: "direct-voice/m-1.ogg", mediaType: "audio/ogg" },
    });
  });

  it.each([
    { kind: "exists" as const },
    { kind: "revoked" as const },
    { kind: "no_client" as const },
  ])("returns $kind from the read, uploading and inserting nothing", async (probe) => {
    const { deps, order } = setup({ probe });

    expect(await writeDirectVoice(deps, { platformAddress: SESSION, voice: VOICE })).toEqual(probe);
    expect(order).toEqual(["probe"]);
  });

  it("throws when the upload fails, inserting nothing, so the delivery's step retries", async () => {
    const { deps, order, attachments } = setup();
    vi.mocked(attachments.put).mockRejectedValue(new Error("bucket unreachable"));

    await expect(
      writeDirectVoice(deps, { platformAddress: SESSION, voice: VOICE }),
    ).rejects.toThrow("bucket unreachable");
    expect(order).toEqual(["probe"]);
  });
});
