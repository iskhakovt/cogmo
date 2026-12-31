/**
 * Record as done the memory writes cogmo still owes for documents the bank
 * already holds: a retain Hindsight took before cogmo could write that down.
 */

import * as R from "remeda";
import type { Transactor } from "../../db/index.js";
import type { AgentStore } from "../store/index.js";
import { turnOf } from "./audit-bank.js";

export interface SettleOwedWritesDeps {
  runInTx: Transactor;
  store: Pick<AgentStore, "applyRetainedTurns" | "getPendingMemories" | "deletePendingMemories">;
}

export interface SettleOwedWritesArgs {
  userId: string;
  documentIds: ReadonlyArray<string>;
}

/** How many turns and staged rows were still owed. */
export async function settleOwedWrites(
  { runInTx, store }: SettleOwedWritesDeps,
  { userId, documentIds }: SettleOwedWritesArgs,
): Promise<{ turns: number; staged: number }> {
  const cursors = R.unique(documentIds.map(turnOf).filter(R.isDefined));
  const documents = new Set(documentIds);
  return runInTx(async (tx) => {
    const turns = await store.applyRetainedTurns(tx, { userId, cursors });
    // The drain retains a staged row under its id.
    const waiting = await store.getPendingMemories(tx, userId);
    const staged = waiting.map((row) => row.id).filter((id) => documents.has(id));
    await store.deletePendingMemories(tx, staged);
    return { turns, staged: staged.length };
  });
}
