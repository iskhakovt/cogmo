/**
 * Record as done the memory writes cogmo still owes for documents the bank
 * already holds: a retain Hindsight took before cogmo could write that down.
 */

import * as R from "remeda";
import type { Transactor } from "../../db/index.js";
import { turnDocumentId } from "../evolution/observation/retain-turn-memories.js";
import type { StoredMemory } from "../evolution/observation/turn-extraction.js";
import type { AgentStore } from "../store/index.js";

export interface SettleOwedWritesDeps {
  runInTx: Transactor;
  store: Pick<
    AgentStore,
    "listOwedTurns" | "applyRetainedTurns" | "getPendingMemories" | "deletePendingMemories"
  >;
}

export interface SettleOwedWritesArgs {
  userId: string;
  documentIds: ReadonlyArray<string>;
  /**
   * Keep the facts of a turn Hindsight took only in part, which nothing will
   * send again: the turn is sent whole or not at all. Called before the writes
   * are recorded, and only when there are some.
   */
  keepUnsent: (facts: ReadonlyArray<StoredMemory>) => Promise<void>;
}

/** How many turns and staged rows were still owed. */
export async function settleOwedWrites(
  { runInTx, store }: SettleOwedWritesDeps,
  { userId, documentIds, keepUnsent }: SettleOwedWritesArgs,
): Promise<{ turns: number; staged: number }> {
  const documents = new Set(documentIds);
  const owed = await runInTx(async (tx) => ({
    turns: await store.listOwedTurns(tx, userId),
    staged: await store.getPendingMemories(tx, userId),
  }));
  const taken = owed.turns.flatMap(({ id, cursor, extraction }) => {
    const [sent, unsent] = R.partition(extraction.items, (_fact, i) =>
      documents.has(turnDocumentId(cursor, i)),
    );
    return sent.length === 0 ? [] : [{ id, unsent }];
  });
  // The drain retains a staged row under its id.
  const staged = owed.staged.map((row) => row.id).filter((id) => documents.has(id));

  const unsent = taken.flatMap((t) => t.unsent);
  if (unsent.length > 0) await keepUnsent(unsent);
  return runInTx(async (tx) => {
    const turns = await store.applyRetainedTurns(tx, { ids: taken.map((t) => t.id) });
    await store.deletePendingMemories(tx, staged);
    return { turns, staged: staged.length };
  });
}
