import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it, vi } from "vitest";
import type { TestProject } from "vitest/node";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { users } from "../agent/store/schema.js";
import { expectDefined } from "./assertions.js";
import { setup } from "./pglite-setup.js";

/** Restores the snapshot at `path` and counts its users, which throws unless it holds the schema. */
async function countUsers(path: string): Promise<number> {
  const client = new PGlite({ loadDataDir: new Blob([await readFile(path)]) });
  try {
    return await drizzle({ client }).$count(users);
  } finally {
    await client.close();
  }
}

describe("pglite setup", () => {
  it("rebuilds the snapshot before each rerun, keeps it when a rebuild fails, and removes it on teardown", async () => {
    const project = mock<TestProject>();
    const teardown = await setup(project);
    let snapshot = "";
    try {
      const [key, value] = expectDefined(project.provide.mock.calls[0], "provide call");
      expect(key).toBe("pgliteSnapshot");
      snapshot = z.string().parse(value);
      const rerun = expectDefined(project.onTestsRerun.mock.calls[0], "rerun hook")[0];

      await writeFile(snapshot, "stale");
      await rerun([]);
      expect(await countUsers(snapshot)).toBe(0);

      // A directory where the builder writes its partial dump fails the build.
      const partial = `${snapshot}.partial`;
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await mkdir(partial);
        await expect(rerun([])).resolves.toBeUndefined();
        expect(consoleError).toHaveBeenCalledOnce();
      } finally {
        consoleError.mockRestore();
        await rm(partial, { recursive: true, force: true });
      }
      expect(await countUsers(snapshot)).toBe(0);
    } finally {
      await teardown();
    }
    await expect(access(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);
});
