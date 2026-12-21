import { describe, expect, it } from "vitest";
import { logger } from "../../logger.js";
import { FAKE_TX, fakeReplyDeliveries, fakeRunInTx } from "../../test/factories.js";
import { failDelivery } from "./fail-delivery.js";

async function setup() {
  const deliveries = fakeReplyDeliveries();
  await deliveries.store.insertReplyDeliveries(FAKE_TX, {
    replyMessageId: "reply-1",
    ownerWorkflowId: "run-1",
    deliveries: [{ sessionId: "session-1", part: "text", status: "owed" }],
  });
  return {
    rows: deliveries.rows,
    deps: { runInTx: fakeRunInTx, transportStore: deliveries.store },
  };
}

describe("failDelivery", () => {
  it("settles an owed row failed (out_of_attempts)", async () => {
    const { deps, rows } = await setup();

    expect(await failDelivery(deps, { deliveryId: "delivery-1", turnLogger: logger })).toEqual({
      kind: "failed",
    });
    expect(rows[0]).toMatchObject({ status: "failed", reason: "out_of_attempts" });
  });

  it("leaves a row already settled as it is", async () => {
    const { deps, rows } = await setup();
    await failDelivery(deps, { deliveryId: "delivery-1", turnLogger: logger });

    expect(await failDelivery(deps, { deliveryId: "delivery-1", turnLogger: logger })).toEqual({
      kind: "settled",
      status: "failed",
    });
    expect(rows).toHaveLength(1);
  });

  it("returns gone for a row that no longer exists", async () => {
    const { deps } = await setup();

    expect(await failDelivery(deps, { deliveryId: "delivery-9", turnLogger: logger })).toEqual({
      kind: "gone",
    });
  });
});
