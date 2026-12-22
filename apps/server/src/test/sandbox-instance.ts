import type { Transaction } from "../db/index.js";
import { type CogmoInstance, DrizzleSandboxStore } from "../sandbox/store/index.js";
import { DrizzleServeStore } from "../serve/store/index.js";

/** Inserts a sandbox instance of a Cogmo process of its own, and that process's row. */
export async function insertSandboxInstance(
  tx: Transaction,
  params: { host: string; pid: number },
): Promise<CogmoInstance> {
  const serveInstanceId = await new DrizzleServeStore().insertInstance(tx);
  return new DrizzleSandboxStore().insertInstance(tx, { ...params, serveInstanceId });
}
