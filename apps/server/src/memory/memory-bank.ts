/**
 * What an operator's audit and repair need of a user's memory bank: every row
 * with its labels, and the few operations that change labels without
 * extracting a fact again. Turns use `MemoryProvider`, which can't list a bank.
 */

import type { Result } from "neverthrow";

export interface BankDocument {
  id: string;
  tags: ReadonlyArray<string>;
  /** How the document's facts are grouped into observations; null: the server's default. */
  observationScopes: string | ReadonlyArray<ReadonlyArray<string>> | null;
  /** Of the text the facts were extracted from, which a reflection can quote. */
  contentHash: string | null;
  createdAt: string | null;
}

export type Consolidation = "pending" | "done" | "failed";

/** A retained fact. A repair changes its tags alone; Hindsight's API can edit its text in place. */
export interface BankFact {
  id: string;
  documentId: string | null;
  kind: string;
  text: string;
  /** What the writer said beside the text, which a reflection can quote. */
  context: string | null;
  tags: ReadonlyArray<string>;
  /** What the writer stored with it, which a reflection reads: `source`, and a skill's name. */
  metadata: Readonly<Record<string, unknown>>;
  /** The names Hindsight linked it to, which a reflection reads and the text may only hint at. */
  entities: ReadonlyArray<string>;
  mentionedAt: string | null;
  occurredStart: string | null;
  occurredEnd: string | null;
  consolidation: Consolidation;
}

/** A sentence Hindsight derived from the facts it names. */
export interface BankObservation {
  id: string;
  text: string;
  tags: ReadonlyArray<string>;
  sourceIds: ReadonlyArray<string>;
}

export interface BankContents {
  documents: ReadonlyArray<BankDocument>;
  facts: ReadonlyArray<BankFact>;
  observations: ReadonlyArray<BankObservation>;
}

export interface BankOperations {
  /** How many wait or run, waits between retries included. One accepted during the count is open. */
  open: number;
  /** How many Hindsight keeps, ended ones included. */
  total: number;
  /**
   * The ids of the newest hundred. While these and `total` stay the same, no
   * operation was accepted: pruning an old one can make up for a new one in
   * the total alone.
   */
  newest: ReadonlyArray<string>;
}

export interface DocumentText {
  text: string | null;
  contentHash: string | null;
}

export type BankError =
  /** Something wrote to the bank between two pages of a read. */
  | { kind: "changing" }
  /** The request failed: its answer's status, or null where there was no answer. */
  | { kind: "unavailable"; operation: string; status: number | null };

export type BankUnavailable = Extract<BankError, { kind: "unavailable" }>;

export interface MemoryBank {
  /** Every document, fact and observation. Consistent only while nothing writes. */
  read(bankId: string): Promise<Result<BankContents, BankError>>;
  /** The text a document's facts were extracted from. Null text: the bank keeps none. */
  readDocument(bankId: string, documentId: string): Promise<Result<DocumentText, BankUnavailable>>;
  readOperations(bankId: string): Promise<Result<BankOperations, BankUnavailable>>;
  /**
   * Set a document's tags and ask for `combined` observations, in one
   * transaction. Each of its facts loses the tags the document dropped and
   * gains the ones it gained; the observations this makes stale are deleted and
   * their facts consolidated again.
   */
  relabelDocument(
    bankId: string,
    documentId: string,
    tags: ReadonlyArray<string>,
  ): Promise<Result<void, BankUnavailable>>;
  /** Delete every observation, with its history, and leave every fact to be consolidated again. */
  clearObservations(bankId: string): Promise<Result<void, BankUnavailable>>;
  /** Start consolidating what waits, facts whose consolidation failed included. */
  consolidate(bankId: string): Promise<Result<void, BankUnavailable>>;
}
