import { access, readFile, writeFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import type { TestProject } from "vitest/node";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { expectDefined } from "./assertions.js";
import { setup } from "./pglite-setup.js";

describe("pglite setup", () => {
  it("rebuilds the snapshot before each rerun and removes it on teardown", async () => {
    const project = mock<TestProject>();
    const teardown = await setup(project);
    const [key, value] = expectDefined(project.provide.mock.calls[0], "provide call");
    expect(key).toBe("pgliteSnapshot");
    const snapshot = z.string().parse(value);
    const rerun = expectDefined(project.onTestsRerun.mock.calls[0], "rerun hook")[0];

    await writeFile(snapshot, "stale");
    await rerun([]);

    const client = new PGlite({ loadDataDir: new Blob([await readFile(snapshot)]) });
    try {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM users");
      expect(rows).toEqual([{ n: 0 }]);
    } finally {
      await client.close();
    }

    await teardown();
    await expect(access(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
