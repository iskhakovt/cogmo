import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Profile } from "../agent/store/index.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { ToolRegistry } from "../agent/tools.js";
import type { Transactor } from "../db/index.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { createTestDatabase } from "../test/pglite.js";
import { createFeatureServices, type FeatureServicesWiring } from "./feature-services.js";
import type { CoreDeps } from "./stages.js";

let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ tx, close } = await createTestDatabase());
});

afterAll(async () => {
  await close();
});

describe("createFeatureServices", () => {
  it("shows a private profile's scheduled tasks to its own turns and to no other profile's", async () => {
    const { id: userId } = await tx((trx) => store.createUser(trx));
    const createProfile = (name: string) =>
      tx((trx) =>
        store
          .createProfile(trx, { userId, name, basePrompt: "p", model: "m", toolSet: [] })
          .then(expectOk),
      );
    const mail = await createProfile("mail");
    const shared = await createProfile("shared");
    await tx((trx) => store.markProfilePrivate(trx, mail.id));
    const load = (id: string) => tx((trx) => store.getProfile(trx, id));

    const featureServices = createFeatureServices(
      mock<CoreDeps>({ runInTx: tx, agentStore: store }),
      mock<FeatureServicesWiring>(),
    );
    const schedulingOf = (profile: Profile | undefined) => {
      const loaded = expectDefined(profile, "profile");
      const { scheduling } = featureServices({
        conversationId: "conversation",
        userId,
        profileId: loaded.id,
        profile: loaded,
        batchSource: "user",
        model: "m",
        tools: new ToolRegistry(),
        liveTools: new ToolRegistry(),
        spokenOrigin: async () => ({ kind: "unclassed" }),
        mayBeShown: () => true,
      });
      return expectDefined(scheduling, "scheduling");
    };
    const mailTurn = schedulingOf(await load(mail.id));
    const task = expectOk(
      await mailTurn.create({ kind: "recurring", cron: "0 9 * * *", prompt: "read the inbox" }),
    );

    expect((await mailTurn.list()).map((t) => t.id)).toEqual([task.id]);
    expect(await schedulingOf(await load(shared.id)).list()).toEqual([]);
  });

  it("gives the coding service the turn whose words a task is recorded under", () => {
    const wiring = mock<FeatureServicesWiring>();
    const spokenOrigin = async () => ({ kind: "unclassed" }) as const;

    createFeatureServices(
      mock<CoreDeps>({ runInTx: tx, agentStore: store }),
      wiring,
    )({
      conversationId: "conversation",
      userId: "user",
      profileId: "profile",
      profile: undefined,
      batchSource: "user",
      model: "m",
      tools: new ToolRegistry(),
      liveTools: new ToolRegistry(),
      spokenOrigin,
      mayBeShown: () => true,
    });

    expect(wiring.codingServiceFactory).toHaveBeenCalledExactlyOnceWith({
      conversationId: "conversation",
      profileId: "profile",
      spokenOrigin,
    });
  });
});
