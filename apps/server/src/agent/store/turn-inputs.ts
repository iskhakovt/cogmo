import { eq } from "drizzle-orm";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { type FrozenTurnInputsValue, turnInputs } from "./schema.js";

export type FrozenTurnInputsRow = FrozenTurnInputsValue;

/**
 * The `turn_inputs` rows. See design/turn-workflow.md → `turn_inputs`.
 *
 * @public Consumed by the turn's use cases from build step 4.
 */
export interface TurnInputStore {
  /**
   * Freeze a turn's inputs once: the first write stores them, and every later
   * one returns the stored row unchanged, whatever it was given.
   */
  insertOrRecoverTurnInputs(
    tx: Transaction,
    turnId: string,
    inputs: FrozenTurnInputsRow,
  ): Promise<FrozenTurnInputsRow>;

  getTurnInputs(tx: Transaction, turnId: string): Promise<FrozenTurnInputsRow | undefined>;
}

export class DrizzleTurnInputStore implements TurnInputStore {
  async insertOrRecoverTurnInputs(
    tx: Transaction,
    turnId: string,
    inputs: FrozenTurnInputsRow,
  ): Promise<FrozenTurnInputsRow> {
    const row = single(
      await tx
        .insert(turnInputs)
        .values({ turnId, inputs })
        .onConflictDoUpdate({
          target: turnInputs.turnId,
          // A no-op SET: the conflict arm returns the stored row.
          set: { turnId },
        })
        .returning({ inputs: turnInputs.inputs }),
    );
    return row.inputs;
  }

  async getTurnInputs(tx: Transaction, turnId: string): Promise<FrozenTurnInputsRow | undefined> {
    const [row] = await tx
      .select({ inputs: turnInputs.inputs })
      .from(turnInputs)
      .where(eq(turnInputs.turnId, turnId));
    return row?.inputs;
  }
}
