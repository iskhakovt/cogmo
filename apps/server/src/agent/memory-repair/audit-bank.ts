/** Take an inventory of a user's bank, with what cogmo's own rows know of it. */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import type { Transactor } from "../../db/index.js";
import type { MemoryBank } from "../../memory/memory-bank.js";
import type { AgentStore } from "../store/index.js";
import { type Inventory, type NotQuiet, readQuietBank } from "./inventory.js";

export interface AuditDeps {
  runInTx: Transactor;
  store: Pick<AgentStore, "listProfileClasses" | "listTurnSpeakers">;
  bank: Pick<MemoryBank, "read" | "countOpenOperations">;
  now: () => Date;
}

export async function auditBank(
  deps: AuditDeps,
  userId: string,
): Promise<Result<Inventory, NotQuiet>> {
  const read = await readQuietBank(deps.bank, userId);
  if (read.isErr()) return err(read.error);
  const contents = read.value;
  const turns = contents.documents.flatMap((d) => {
    const cursor = turnOf(d.id);
    return cursor === undefined ? [] : [{ documentId: d.id, cursor }];
  });
  const { classes, speakers } = await deps.runInTx(async (tx) => ({
    classes: await deps.store.listProfileClasses(tx, userId),
    speakers: await deps.store.listTurnSpeakers(tx, userId, R.unique(turns.map((t) => t.cursor))),
  }));
  return ok({
    version: 1,
    userId,
    takenAt: deps.now().toISOString(),
    classes: registryOf(classes),
    speakers: Object.fromEntries(turns.map((t) => [t.documentId, speakers.get(t.cursor) ?? []])),
    ...contents,
  });
}

/** The class registry as an inventory holds it. */
export function registryOf(
  classes: ReadonlyArray<{ name: string; restricted: boolean; createdAt: Date }>,
): Inventory["classes"] {
  return classes.map((c) => ({
    name: c.name,
    restricted: c.restricted,
    createdAt: c.createdAt.toISOString(),
  }));
}

/** The cursor of the turn an Observer's document came from (`turnDocumentId`). */
export function turnOf(documentId: string): string | undefined {
  return documentId.match(/^observer:turn:([0-9a-f-]{36}):\d+$/)?.[1];
}
