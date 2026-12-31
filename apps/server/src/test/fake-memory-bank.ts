/**
 * A `MemoryBank` in memory that relabels and consolidates as Hindsight 1.4.1
 * does (`update_document`, `relabelled_unit_tags`, `_resolve_obs_tags_list`):
 * a relabel gives each fact what its document's tags gained and takes what they
 * lost, deletes the observations built from a fact it moved and queues every
 * fact of them. The model behind it merges all facts of one scope.
 */

import * as R from "remeda";
import type {
  BankContents,
  BankDocument,
  BankFact,
  BankObservation,
  MemoryBank,
} from "../memory/memory-bank.js";
import { observationTags } from "./hindsight-model.js";

export interface SeedDocument {
  id: string;
  tags: ReadonlyArray<string>;
  /** Omitted: `per_tag`, as facts were retained before they had one origin. */
  scopes?: string;
  createdAt?: string;
  facts: ReadonlyArray<{
    id: string;
    text?: string;
    tags?: ReadonlyArray<string>;
    source?: string;
  }>;
}

/** A fact's tags once its document's went from `before` to `after`. */
export function relabelledTags(
  fact: ReadonlyArray<string>,
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): string[] {
  const gained = after.filter((t) => !before.includes(t));
  return R.unique([...fact.filter((t) => !before.includes(t) || after.includes(t)), ...gained]);
}

export class FakeMemoryBank implements MemoryBank {
  documents: BankDocument[] = [];
  facts: BankFact[] = [];
  observations: BankObservation[] = [];
  /** Every change asked for, in order. */
  readonly calls: string[] = [];
  /** Runs before each change; a test throws from it to end a repair there. */
  beforeCall: (call: string) => void = () => {};
  /** Hindsight accepts a relabel whose consolidation it then fails to submit. */
  loseSubmissions = false;
  /** The facts whose next consolidation fails. */
  readonly failing = new Set<string>();
  /** The consolidation never ends. */
  stuck = false;
  #open = 0;
  #made = 0;

  constructor(seed: ReadonlyArray<SeedDocument>) {
    for (const document of seed) this.retain(document);
    this.#open = 0;
    this.#consolidate();
  }

  /** Store a document, replacing one under its id, and queue its facts. */
  retain(d: SeedDocument): void {
    const old = this.facts.filter((f) => f.documentId === d.id).map((f) => f.id);
    this.#invalidate(old);
    this.documents = [
      ...this.documents.filter((x) => x.id !== d.id),
      {
        id: d.id,
        tags: d.tags,
        observationScopes: d.scopes ?? "per_tag",
        createdAt: d.createdAt ?? "2026-06-01T00:00:00Z",
      },
    ];
    this.facts = [
      ...this.facts.filter((f) => f.documentId !== d.id),
      ...d.facts.map(
        (f): BankFact => ({
          id: f.id,
          documentId: d.id,
          kind: "world",
          text: f.text ?? `text of ${f.id}`,
          tags: f.tags ?? d.tags,
          source: f.source ?? "conversation",
          mentionedAt: "2026-06-01T00:00:00Z",
          occurredStart: null,
          occurredEnd: null,
          consolidation: "pending",
        }),
      ),
    ];
    this.#open = 1;
  }

  /** Time passes: what is open finishes. */
  tick(): void {
    if (this.#open === 0 || this.stuck) return;
    this.#open = 0;
    this.#consolidate();
  }

  async read(): Promise<BankContents> {
    return structuredClone({
      documents: this.documents,
      facts: this.facts,
      observations: this.observations,
    });
  }

  async countOpenOperations(): Promise<number> {
    return this.#open;
  }

  async relabelDocument(
    _bankId: string,
    documentId: string,
    tags: ReadonlyArray<string>,
  ): Promise<void> {
    this.#called(`relabel ${documentId}`);
    const document = this.documents.find((d) => d.id === documentId);
    if (document === undefined) throw new Error(`update document 404: ${documentId}`);
    const relabelled = (f: BankFact) => relabelledTags(f.tags, document.tags, tags);
    const moved = this.facts.filter(
      (f) =>
        f.documentId === documentId &&
        (document.observationScopes !== "combined" || !R.isDeepEqual(relabelled(f), [...f.tags])),
    );
    this.facts = this.facts.map((f) =>
      f.documentId === documentId ? { ...f, tags: relabelled(f) } : f,
    );
    this.documents = this.documents.map((d) =>
      d.id === documentId ? { ...d, tags, observationScopes: "combined" } : d,
    );
    this.#invalidate(moved.map((f) => f.id));
    if (moved.length > 0 && !this.loseSubmissions) this.#open = 1;
  }

  async clearObservations(_bankId: string, factId: string): Promise<void> {
    this.#called(`clear ${factId}`);
    this.#invalidate([factId]);
    this.#open = 1;
  }

  async consolidate(): Promise<void> {
    this.#called("consolidate");
    this.facts = this.facts.map((f) =>
      f.consolidation === "failed" ? { ...f, consolidation: "pending" } : f,
    );
    this.#open = 1;
  }

  #called(call: string): void {
    this.beforeCall(call);
    this.calls.push(call);
  }

  #invalidate(factIds: ReadonlyArray<string>): void {
    const [stale, kept] = R.partition(this.observations, (o) =>
      o.sourceIds.some((id) => factIds.includes(id)),
    );
    this.observations = kept;
    const queued = new Set([...factIds, ...stale.flatMap((o) => o.sourceIds)]);
    this.facts = this.facts.map((f) => (queued.has(f.id) ? { ...f, consolidation: "pending" } : f));
  }

  #consolidate(): void {
    for (const fact of this.facts.filter((f) => f.consolidation === "pending")) {
      const failed = this.failing.delete(fact.id);
      this.facts = this.facts.map((f) =>
        f.id === fact.id ? { ...f, consolidation: failed ? "failed" : "done" } : f,
      );
      if (!failed) this.#observe(fact);
    }
  }

  #observe(fact: BankFact): void {
    const scopes = this.documents.find((d) => d.id === fact.documentId)?.observationScopes;
    for (const tags of observationTags(
      fact.tags,
      typeof scopes === "string" ? scopes : undefined,
    )) {
      const key = [...tags].sort().join();
      const same = this.observations.find((o) => [...o.tags].sort().join() === key);
      const made: BankObservation = {
        id: `observation-${++this.#made}`,
        text: `an observation of ${key}`,
        tags,
        sourceIds: R.unique([...(same?.sourceIds ?? []), fact.id]),
      };
      this.observations = [...this.observations.filter((o) => o !== same), made];
    }
  }
}
