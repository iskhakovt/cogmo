import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDraft, seedUser } from "../../test/skill-drafts.js";
import { DrizzleSkillDraftStore } from "../store/drafts.js";
import { oweDraftWakes } from "./owe-draft-wakes.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let owner: string;
const wake = vi.fn(async () => {});

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  owner = await seedUser(db);
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const owe = (runId: string) =>
  oweDraftWakes(
    {
      runInTx: tx,
      draftStore: new DrizzleSkillDraftStore(),
      owedEvents: new DrizzleOwedEventStore(),
      relay: { wake },
    },
    runId,
  );
const owed = async () => (await db.select().from(owedEvents)).map(({ eventId }) => eventId);

describe("oweDraftWakes", () => {
  it("owes each open draft one wake a run, however often the run repeats", async () => {
    const { id } = await seedDraft(tx, owner);

    expect(await owe("run-1")).toBe(1);
    expect(await owe("run-1")).toBe(1);
    expect(await owed()).toEqual([`skill-draft-wake-${id}-run-1`]);

    await owe("run-2");
    expect((await owed()).sort()).toEqual([
      `skill-draft-wake-${id}-run-1`,
      `skill-draft-wake-${id}-run-2`,
    ]);
    expect(wake).toHaveBeenCalledTimes(3);
  });

  it("owes an ended draft nothing", async () => {
    await seedDraft(tx, owner, { state: { status: "abandoned" } });
    expect(await owe("run-1")).toBe(0);
    expect(await owed()).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
  });
});
