import { describe, expect, it } from "vitest";
import { createRegistry, defineFunction } from "./define.js";

const base = { id: "fn", workflowType: "wf" } as const;
const debounce = {
  key: (data: { conversationId: string }) => data.conversationId,
  order: (data: { inboundMessageId: string }) => data.inboundMessageId,
  periodMs: 100,
  timeoutMs: null,
};

describe("defineFunction", () => {
  const cron = { schedule: "* * * * *", paused: false };
  it.each([
    ["no trigger and no cron", () => defineFunction({ ...base }), "needs a trigger or a cron"],
    [
      "an id with ':'",
      () => defineFunction({ ...base, id: "a:b", trigger: "inbound/ready" }),
      "free of ':'",
    ],
    [
      "cancelOn alone",
      () =>
        defineFunction({
          ...base,
          trigger: "response/ready",
          cancelOn: { event: "inbound/arrived", key: () => "k" },
        }),
      "exactly one of idempotency",
    ],
    [
      "cancelOn with concurrency",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/ready",
          concurrency: { limit: 1 },
          idempotency: () => "k",
          cancelOn: { event: "inbound/arrived", key: () => "k" },
        }),
      "can't reach a job queued in a lane",
    ],
    [
      "cancelOn with both idempotency and debounce",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          idempotency: () => "k",
          debounce,
          cancelOn: { event: "inbound/arrived", key: () => "k", order: () => "o" },
        }),
      "exactly one of idempotency",
    ],
    [
      "a timer cancel without an order",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          debounce,
          cancelOn: { event: "inbound/arrived", key: () => "k" },
        }),
      "needs an order",
    ],
    [
      "a cancel on an orderless window",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          debounce: { key: debounce.key, periodMs: 100, timeoutMs: null },
          cancelOn: { event: "inbound/arrived", key: () => "k", order: () => "o" },
        }),
      "an orderless window takes no cancelOn",
    ],
    [
      "debounce with idempotency",
      () =>
        defineFunction({ ...base, trigger: "inbound/arrived", debounce, idempotency: () => "k" }),
      "takes no idempotency",
    ],
    [
      "a cron alone with a lane",
      () => defineFunction({ ...base, cron, concurrency: { limit: 1 } }),
      "a cron alone takes no flow control",
    ],
    [
      "a cron alone with a where",
      () => defineFunction({ ...base, cron, where: () => true }),
      "a cron alone takes no flow control",
    ],
    [
      "a cron with a trigger and no lane",
      () => defineFunction({ ...base, trigger: "model-catalog/refresh.requested", cron }),
      "one unkeyed lane",
    ],
    [
      "a cron with a trigger and a keyed lane",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/ready",
          concurrency: { limit: 1, key: () => "k" },
          cron,
        }),
      "one unkeyed lane",
    ],
    ...[
      { concurrency: { limit: 1 } },
      { debounce },
      { idempotency: () => "k" },
      { cancelOn: { event: "inbound/arrived" as const, key: () => "k" } },
      { cron },
    ].map((control): [string, () => unknown, string] => [
      `an entity with ${Object.keys(control).join()}`,
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          entity: { key: () => "k" },
          ...control,
        }),
      "an entity takes no",
    ]),
    [
      "an entity without a trigger",
      () => defineFunction({ ...base, entity: { key: () => "k" } }),
      "needs a trigger",
    ],
    [
      "a zero limit",
      () => defineFunction({ ...base, trigger: "inbound/ready", concurrency: { limit: 0 } }),
      "positive integer",
    ],
    [
      "a scope with ':'",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/ready",
          concurrency: { scope: "a:b", limit: 1 },
        }),
      "scope must be free",
    ],
    [
      "a non-positive period",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          debounce: { ...debounce, periodMs: 0 },
        }),
      "periodMs must be positive",
    ],
    [
      "a ceiling below the period",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          debounce: { ...debounce, timeoutMs: 50 },
        }),
      "at least periodMs",
    ],
    [
      "an id past 64 characters",
      () => defineFunction({ ...base, id: "f".repeat(65), trigger: "inbound/ready" }),
      "at most 64 characters",
    ],
    ...["lane", "debounce", "cron"].map((id): [string, () => unknown, string] => [
      `the flow layer's own id prefix ${id}`,
      () => defineFunction({ ...base, id, trigger: "inbound/ready" }),
      "reserved",
    ]),
  ])("rejects %s", (_name, define, message) => {
    expect(define).toThrow(message);
  });

  it.each([
    ["a plain trigger", () => defineFunction({ ...base, trigger: "inbound/ready" })],
    ["a cron alone", () => defineFunction({ ...base, cron: { ...cron, paused: true } })],
    [
      "a cron with a trigger on one lane",
      () =>
        defineFunction({
          ...base,
          trigger: "model-catalog/refresh.requested",
          concurrency: { limit: 1 },
          cron,
        }),
    ],
    [
      "a one-shot waiter",
      () =>
        defineFunction({
          ...base,
          trigger: "conversation/boundary/pending",
          idempotency: () => "k",
          cancelOn: { event: "conversation/boundary/resolved", key: () => "k" },
        }),
    ],
    [
      "a restartable timer",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          debounce,
          cancelOn: { event: "inbound/arrived", key: () => "k", order: () => "o" },
        }),
    ],
    [
      "an orderless window",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          debounce: { key: debounce.key, periodMs: 100, timeoutMs: 1_000 },
        }),
    ],
    [
      "an entity with a where",
      () =>
        defineFunction({
          ...base,
          trigger: "coding/task/start",
          where: () => true,
          entity: { key: (data) => data.taskId },
        }),
    ],
    [
      "a debounced, laned function",
      () =>
        defineFunction({
          ...base,
          trigger: "inbound/arrived",
          debounce,
          concurrency: { limit: 1 },
        }),
    ],
  ])("accepts %s", (_name, define) => {
    expect(define).not.toThrow();
  });

  it("scopes a lane to the function unless it names a scope", () => {
    const own = defineFunction({ ...base, trigger: "inbound/ready", concurrency: { limit: 1 } });
    const shared = defineFunction({
      ...base,
      trigger: "inbound/ready",
      concurrency: { scope: "conversation-turn", limit: 1 },
    });
    expect([own.lane?.scope, shared.lane?.scope]).toEqual(["fn", "conversation-turn"]);
  });

  it("refuses to key an event of another name", () => {
    const fn = defineFunction({
      ...base,
      trigger: "inbound/ready",
      concurrency: { limit: 1, key: (data) => data.conversationId },
    });
    expect(() =>
      fn.lane?.key?.({
        name: "response/ready",
        id: "e",
        data: { conversationId: "c", messageId: "m" },
      }),
    ).toThrow("expected a inbound/ready event");
  });
});

describe("createRegistry", () => {
  const laned = (id: string, scope: string, limit: number) =>
    defineFunction({
      id,
      workflowType: "wf",
      trigger: "inbound/ready",
      concurrency: { scope, limit },
    });

  it("refuses functions sharing a lane scope with different limits", () => {
    expect(() => createRegistry([laned("a", "s", 1), laned("b", "s", 2)])).toThrow(
      "lane scope s is declared with limits 1 and 2",
    );
  });

  it("refuses duplicate ids", () => {
    expect(() => createRegistry([laned("a", "s", 1), laned("a", "t", 1)])).toThrow("unique");
  });

  it("accepts a shared scope with one limit", () => {
    const registry = createRegistry([laned("a", "s", 1), laned("b", "s", 1)]);
    expect(registry.get("b")?.lane?.scope).toBe("s");
  });
});
