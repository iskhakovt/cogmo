import * as p from "@clack/prompts";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "../../secrets/encryption.js";
import { DrizzleSecretsStore } from "../../secrets/store/index.js";
import { skillDeploys } from "../../skills/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, runClackValidate } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDeploy } from "../../test/skill-drafts.js";
import { buildWizardDeps, FAKE_TX, resetClackPrompts } from "../../test/wizard.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { channelSessions, channels, userIdentities } from "../../transport/store/schema.js";
import { WizardCancelled } from "./step.js";
import { stepConfigureTelegram } from "./telegram.js";

vi.mock("@clack/prompts", async () =>
  (await import("../../test/clack-prompts-mock.js")).clackPromptsMock(),
);

const { validateTelegramTokenSpy } = vi.hoisted(() => ({
  validateTelegramTokenSpy: vi.fn(),
}));

vi.mock("../validate.js", () => ({
  validateTelegramToken: validateTelegramTokenSpy,
}));

vi.mock("../seed.js", () => ({
  seedChannelRules: vi.fn().mockResolvedValue(undefined),
}));

beforeEach(() => {
  vi.clearAllMocks();
  resetClackPrompts();
  validateTelegramTokenSpy.mockReset();
});

describe("stepConfigureTelegram", () => {
  it("keeps existing channel when 'keep' is selected and seeds channel rules", async () => {
    const deps = buildWizardDeps();
    deps.transportStore.getChannelByType.mockResolvedValue({
      id: "ch-1",
      type: "telegram",
    } as never);
    vi.mocked(p.select).mockResolvedValueOnce("keep");

    const result = await stepConfigureTelegram(deps, "u-1");

    expect(result).toEqual({});
    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
    expect(deps.transportStore.removeChannel).not.toHaveBeenCalled();
  });

  it("skips entirely when no channel exists AND user declines", async () => {
    const deps = buildWizardDeps();
    deps.transportStore.getChannelByType.mockResolvedValue(undefined);
    vi.mocked(p.confirm).mockResolvedValueOnce(false);

    const result = await stepConfigureTelegram(deps, "u-1");

    expect(result).toEqual({});
    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
  });

  it("happy path: validates token, creates channel + identity rows for each allowlisted user", async () => {
    const deps = buildWizardDeps();
    deps.transportStore.getChannelByType.mockResolvedValue(undefined);
    deps.transportStore.createChannel.mockResolvedValue({ id: "ch-new" });
    vi.mocked(p.confirm).mockResolvedValueOnce(true); // add channel
    vi.mocked(p.password).mockResolvedValueOnce("123:ABCdef");
    validateTelegramTokenSpy.mockResolvedValueOnce({
      valid: true,
      meta: { botUsername: "cogmo_test_bot" },
    });
    vi.mocked(p.text).mockResolvedValueOnce("111, 222 ,333");

    const result = await stepConfigureTelegram(deps, "u-1");

    expect(result).toEqual({ botUsername: "cogmo_test_bot" });
    expect(deps.secretsStore.putSecret).toHaveBeenCalledWith(
      FAKE_TX,
      expect.objectContaining({ name: "telegram_bot_token" }),
    );
    expect(deps.transportStore.createChannel).toHaveBeenCalledWith(FAKE_TX, {
      type: "telegram",
      credentials: { tokenSecretName: "telegram_bot_token" },
      identityMode: "mapped",
    });
    expect(deps.transportStore.createIdentity).toHaveBeenCalledTimes(3);
  });

  it("bails out gracefully when token validation fails — no channel row created", async () => {
    const deps = buildWizardDeps();
    deps.transportStore.getChannelByType.mockResolvedValue(undefined);
    vi.mocked(p.confirm).mockResolvedValueOnce(true);
    vi.mocked(p.password).mockResolvedValueOnce("123:ABC");
    validateTelegramTokenSpy.mockResolvedValueOnce({ valid: false, error: "401 Unauthorized" });

    const result = await stepConfigureTelegram(deps, "u-1");

    expect(result).toEqual({});
    expect(deps.transportStore.createChannel).not.toHaveBeenCalled();
    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
  });

  it("stores nothing when a first channel's allowlist prompt is cancelled", async () => {
    const deps = buildWizardDeps();
    deps.transportStore.getChannelByType.mockResolvedValue(undefined);
    deps.transportStore.createChannel.mockResolvedValue({ id: "ch-new" });
    vi.mocked(p.confirm).mockResolvedValueOnce(true);
    vi.mocked(p.password).mockResolvedValueOnce("123:ABC");
    validateTelegramTokenSpy.mockResolvedValueOnce({ valid: true, meta: { botUsername: "x" } });
    vi.mocked(p.text).mockResolvedValueOnce("cancelled");
    vi.mocked(p.isCancel).mockImplementation((value) => value === "cancelled");

    await expect(stepConfigureTelegram(deps, "u-1")).rejects.toBeInstanceOf(WizardCancelled);

    expect(deps.secretsStore.putSecret).not.toHaveBeenCalled();
    expect(deps.transportStore.createChannel).not.toHaveBeenCalled();
  });

  it("replaces an existing channel when 'replace' is selected, then prompts for new token", async () => {
    const deps = buildWizardDeps();
    deps.transportStore.getChannelByType.mockResolvedValue({
      id: "ch-old",
      type: "telegram",
    } as never);
    deps.transportStore.createChannel.mockResolvedValue({ id: "ch-new" });
    vi.mocked(p.select).mockResolvedValueOnce("replace");
    vi.mocked(p.password).mockResolvedValueOnce("999:NEW");
    validateTelegramTokenSpy.mockResolvedValueOnce({
      valid: true,
      meta: { botUsername: "new_bot" },
    });
    vi.mocked(p.text).mockResolvedValueOnce("42");

    const result = await stepConfigureTelegram(deps, "u-1");

    expect(result).toEqual({ botUsername: "new_bot" });
    expect(deps.transportStore.removeChannel).toHaveBeenCalledWith(FAKE_TX, "ch-old");
    expect(deps.transportStore.createChannel).toHaveBeenCalled();
  });

  it("validates the bot-token format: rejects strings without a colon", async () => {
    const deps = buildWizardDeps();
    deps.transportStore.getChannelByType.mockResolvedValue(undefined);
    deps.transportStore.createChannel.mockResolvedValue({ id: "ch" });
    vi.mocked(p.confirm).mockResolvedValueOnce(true);
    vi.mocked(p.password).mockResolvedValueOnce("123:ABC");
    validateTelegramTokenSpy.mockResolvedValueOnce({
      valid: true,
      meta: { botUsername: "test" },
    });
    vi.mocked(p.text).mockResolvedValueOnce("42");

    await stepConfigureTelegram(deps, "u-1");

    const passCall = vi.mocked(p.password).mock.calls[0]?.[0];
    expect(runClackValidate(passCall?.validate, "nocolon")).toMatch(/colon/);
    expect(runClackValidate(passCall?.validate, "123:ABC")).toBeUndefined();
  });

  it("validates allowlist format: rejects non-numeric IDs", async () => {
    const deps = buildWizardDeps();
    deps.transportStore.getChannelByType.mockResolvedValue(undefined);
    deps.transportStore.createChannel.mockResolvedValue({ id: "ch" });
    vi.mocked(p.confirm).mockResolvedValueOnce(true);
    vi.mocked(p.password).mockResolvedValueOnce("123:ABC");
    validateTelegramTokenSpy.mockResolvedValueOnce({
      valid: true,
      meta: { botUsername: "x" },
    });
    vi.mocked(p.text).mockResolvedValueOnce("42");

    await stepConfigureTelegram(deps, "u-1");

    const textCall = vi.mocked(p.text).mock.calls[0]?.[0];
    expect(runClackValidate(textCall?.validate, "")).toMatch(/required/);
    expect(runClackValidate(textCall?.validate, "abc,42")).toMatch(/not a valid numeric/);
    expect(runClackValidate(textCall?.validate, "42, 99")).toBeUndefined();
  });
});

describe("stepConfigureTelegram over an existing channel (real stores)", () => {
  const CANCEL: typeof p.CANCEL_SYMBOL = Symbol("cancel") as never;
  const transportStore = new DrizzleTransportStore();
  const secretsStore = new DrizzleSecretsStore(
    deriveMasterKey(parseMasterKey(generateMasterKey()), "cogmo/secrets-at-rest/v1"),
  );
  let db: Database;
  let tx: Transactor;
  let close: () => Promise<void>;
  let userId: string;

  beforeAll(async () => {
    ({ db, tx, close } = await createTestDatabase());
  });

  afterAll(async () => {
    await close();
  });

  beforeEach(async () => {
    await truncateAll(db);
    const conversation = await seedConversation(tx);
    userId = conversation.userId;
    await tx(async (trx) => {
      await secretsStore.putSecret(trx, {
        name: "telegram_bot_token",
        plaintext: "1:OLD",
        description: "old",
      });
      const { id: channelId } = await transportStore.createChannel(trx, {
        type: "telegram",
        credentials: { tokenSecretName: "telegram_bot_token" },
        identityMode: "mapped",
      });
      await transportStore.createIdentity(trx, { userId, channelId, platformHandle: "111" });
      await trx.insert(channelSessions).values({
        channelId,
        platformAddress: "111",
        conversationId: conversation.conversationId,
        status: "active",
        receive: "routed",
      });
    });
    vi.mocked(p.isCancel).mockImplementation((value) => value === CANCEL);
    vi.mocked(p.select).mockResolvedValueOnce("replace");
  });

  function reconfigure() {
    return stepConfigureTelegram(
      { ...buildWizardDeps(), runInTx: tx, transportStore, secretsStore },
      userId,
    );
  }

  /** The channel, its allowed accounts, its sessions and its token. */
  async function stored() {
    return {
      channels: await db.select().from(channels).where(eq(channels.type, "telegram")),
      handles: (await db.select().from(userIdentities)).map((row) => row.platformHandle),
      sessions: await db.select().from(channelSessions),
      token: await tx((trx) => secretsStore.getSecret(trx, "telegram_bot_token")),
    };
  }

  it("keeps the channel when Telegram refuses the new token", async () => {
    const before = await stored();
    vi.mocked(p.password).mockResolvedValueOnce("2:REFUSED");
    validateTelegramTokenSpy.mockResolvedValueOnce({ valid: false, error: "401 Unauthorized" });

    expect(await reconfigure()).toEqual({});

    expect(before.sessions).toHaveLength(1);
    expect(await stored()).toEqual(before);
  });

  it("keeps the channel when the token prompt is cancelled", async () => {
    const before = await stored();
    vi.mocked(p.password).mockResolvedValueOnce(CANCEL);

    await expect(reconfigure()).rejects.toBeInstanceOf(WizardCancelled);

    expect(await stored()).toEqual(before);
  });

  it("keeps the channel and its token when the allowlist prompt is cancelled", async () => {
    const before = await stored();
    vi.mocked(p.password).mockResolvedValueOnce("2:NEW");
    validateTelegramTokenSpy.mockResolvedValueOnce({ valid: true, meta: { botUsername: "new" } });
    vi.mocked(p.text).mockResolvedValueOnce(CANCEL);

    await expect(reconfigure()).rejects.toBeInstanceOf(WizardCancelled);

    expect(await stored()).toEqual(before);
  });

  it("keeps the channel and its token when a later write of the replacement fails", async () => {
    const before = await stored();
    vi.mocked(p.password).mockResolvedValueOnce("2:NEW");
    validateTelegramTokenSpy.mockResolvedValueOnce({ valid: true, meta: { botUsername: "new" } });
    // The second identity breaks the unique index on a channel's handles.
    vi.mocked(p.text).mockResolvedValueOnce("42,42");

    await expect(reconfigure()).rejects.toMatchObject({ cause: { code: "23505" } });

    expect(await stored()).toEqual(before);
  });

  it("keeps the channel and its token when the channel can't be removed", async () => {
    const [identity] = await db.select().from(userIdentities);
    await seedDeploy(db, "approved-from-telegram", "live");
    await db
      .update(skillDeploys)
      .set({ approvedBy: expectDefined(identity, "the allowed account").id });
    const before = await stored();
    vi.mocked(p.password).mockResolvedValueOnce("2:NEW");
    validateTelegramTokenSpy.mockResolvedValueOnce({ valid: true, meta: { botUsername: "new" } });
    vi.mocked(p.text).mockResolvedValueOnce("222");

    await expect(reconfigure()).rejects.toMatchObject({ cause: { code: "23503" } });

    expect(await stored()).toEqual(before);
  });

  it("replaces the channel, its accounts and its sessions once the new token works", async () => {
    const before = await stored();
    vi.mocked(p.password).mockResolvedValueOnce("2:NEW");
    validateTelegramTokenSpy.mockResolvedValueOnce({ valid: true, meta: { botUsername: "new" } });
    vi.mocked(p.text).mockResolvedValueOnce("222, 333");

    expect(await reconfigure()).toEqual({ botUsername: "new" });

    const after = await stored();
    expect(after.channels).toHaveLength(1);
    expect(after.channels[0]?.id).not.toBe(before.channels[0]?.id);
    expect(after.handles.toSorted()).toEqual(["222", "333"]);
    expect(after.sessions).toEqual([]);
    expect(after.token).toBe("2:NEW");
  });
});
