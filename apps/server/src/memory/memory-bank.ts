/**
 * What an operator's audit and repair need of a user's memory bank: every row
 * with its labels, and the few operations that change labels without
 * extracting a fact again. Turns use `MemoryProvider`, which can't list a bank.
 */

export interface BankDocument {
  id: string;
  tags: ReadonlyArray<string>;
  /** How the document's facts are grouped into observations; null: the server's default. */
  observationScopes: string | ReadonlyArray<ReadonlyArray<string>> | null;
  createdAt: string | null;
}

export type Consolidation = "pending" | "done" | "failed";

/** A retained fact. Its text and dates never change; its tags do. */
export interface BankFact {
  id: string;
  documentId: string | null;
  kind: string;
  text: string;
  tags: ReadonlyArray<string>;
  /** `metadata.source`, as the writer set it. */
  source: string | null;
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

export interface MemoryBank {
  /** Every document, fact and observation. Consistent only while nothing writes. */
  read(bankId: string): Promise<BankContents>;
  /** How many operations wait or run, waits between retries included. */
  countOpenOperations(bankId: string): Promise<number>;
  /**
   * Set a document's tags and ask for `combined` observations, in one
   * transaction. Each of its facts loses the tags the document dropped and
   * gains the ones it gained; the observations this makes stale are deleted and
   * their facts consolidated again.
   */
  relabelDocument(bankId: string, documentId: string, tags: ReadonlyArray<string>): Promise<void>;
  /** Delete the observations built from a fact and consolidate their facts again. */
  clearObservations(bankId: string, factId: string): Promise<void>;
  /** Start consolidating what waits, facts whose consolidation failed included. */
  consolidate(bankId: string): Promise<void>;
}
