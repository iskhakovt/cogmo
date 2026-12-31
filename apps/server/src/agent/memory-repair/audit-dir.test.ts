import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as R from "remeda";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectOk } from "../../test/assertions.js";
import { AuditDir } from "./audit-dir.js";
import { decide } from "./decisions.js";

const NOW = new Date("2026-07-01T00:00:00Z");

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "audit-dir-"));
});
afterEach(() => rm(root, { recursive: true }));

describe("AuditDir", () => {
  it("keeps every decision of commands that run at once, and the order of later ones", async () => {
    const dir = join(root, "audit");
    expectOk(await AuditDir.create(dir));
    const ids = R.times(8, (i) => `document-${i}`);
    const record = async (id: string) =>
      expectOk(await AuditDir.open(dir)).appendDecision(decide([{ id, digest: "d" }], null, NOW));

    await Promise.all(ids.map(record));
    await record("last");

    const decided = expectOk(await expectOk(await AuditDir.open(dir)).decisions()).map(
      (d) => d.documents[0]?.id,
    );
    expect(decided.slice(0, -1).sort()).toEqual(ids);
    expect(decided.at(-1)).toBe("last");
  });

  it("holds one whole result when two repairs write theirs at once", async () => {
    const files = expectOk(await AuditDir.create(join(root, "audit")));
    const progress = [true, false].map((observationsCleared) => ({
      takenAt: NOW.toISOString(),
      observationsCleared,
    }));

    await Promise.all(R.times(8, () => progress.map((p) => files.saveRepairProgress(p))).flat());

    expect(progress).toContainEqual(expectOk(await files.repairProgress()));
    expect(await readdir(join(root, "audit"))).toEqual(["repair.json"]);
  });
});
