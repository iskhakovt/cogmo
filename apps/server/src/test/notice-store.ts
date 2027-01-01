import type { NoticeRow } from "../agent/store/index.js";
import type { SendNoticeDeps } from "../transport/send-notice.js";
import { expectDefined } from "./assertions.js";

/** A notice store in memory, and its rows by key. */
export function fakeNoticeStore(): SendNoticeDeps["agentStore"] & {
  rows: ReadonlyMap<string, NoticeRow>;
} {
  const rows = new Map<string, NoticeRow>();
  return {
    rows,
    findNotice: async (_tx, key) => rows.get(key),
    async insertNotice(_tx, identity, notice) {
      const row: NoticeRow = {
        id: `notice-${rows.size + 1}`,
        ...identity,
        status: notice.status,
        reason: notice.status === "skipped" ? notice.reason : null,
        conversationId: notice.status === "sending" ? notice.conversationId : null,
        text: notice.status === "sending" ? notice.text : null,
        subject: null,
        profileId: null,
        origin: null,
        shownMessageId: null,
        createdAt: new Date(),
      };
      rows.set(identity.key, row);
      return row;
    },
    async settleNotice(_tx, id, outcome) {
      const found = [...rows.values()].find((row) => row.id === id);
      const row = expectDefined(found, `notice ${id}`);
      if (row.status !== "sending") return row;
      const reason = outcome.status === "failed" ? outcome.reason : null;
      const settled: NoticeRow = { ...row, status: outcome.status, reason };
      rows.set(row.key, settled);
      return settled;
    },
  };
}
