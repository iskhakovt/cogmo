import * as R from "remeda";

/**
 * The raw secret values `ctx.secrets.get` gave each run in flight, so the
 * audit can keep them out of a request's path (design/skills.md → Egress
 * proxy → Audit).
 */
export class IssuedSecrets {
  readonly #byRun = new Map<string, Set<string>>();

  /** This process runs the skill, so it knows every value the run is given. */
  open(runId: string): void {
    this.#byRun.set(runId, new Set());
  }

  issue(runId: string, value: string): void {
    const issued = this.#byRun.get(runId);
    if (issued === undefined) throw new Error(`a secret was issued to run ${runId}, not open here`);
    if (value !== "") issued.add(value);
  }

  close(runId: string): void {
    this.#byRun.delete(runId);
  }

  /**
   * `path` with `{{raw}}` for each value issued to the run, however it is
   * percent-encoded; empty for a run that is not open here, whose values
   * nobody here can tell.
   */
  redact(runId: string, path: string): string {
    const issued = this.#byRun.get(runId);
    return issued === undefined ? "" : redactValues(path, [...issued]);
  }
}

interface Range {
  from: number;
  to: number;
}

function redactValues(path: string, values: ReadonlyArray<string>): string {
  const ranges = R.unique(values.flatMap((value) => [value, asPath(value)]))
    .filter((spelling) => spelling !== "")
    .flatMap((spelling) => occurrences(path, spelling));
  const { text, at } = merged(ranges).reduce(
    (done, { from, to }) => ({ text: `${done.text}${path.slice(done.at, from)}{{raw}}`, at: to }),
    { text: "", at: 0 },
  );
  return text + path.slice(at);
}

/** Every place `wanted` is in `path`, overlapping ones included. */
function occurrences(path: string, wanted: string): Range[] {
  const characters = Array.from(wanted, (text) => ({ text, bytes: hexOf(text) }));
  const found: Range[] = [];
  for (let from = 0; from < path.length; from += 1) {
    let ends = [from];
    for (const character of characters) {
      ends = ends.flatMap((at) => endsOf(path, at, character));
      if (ends.length === 0) break;
    }
    if (ends.length > 0) found.push({ from, to: ends.reduce((a, b) => Math.max(a, b)) });
  }
  return found;
}

interface Character {
  text: string;
  /** Its UTF-8 bytes, each as two hex digits. */
  bytes: ReadonlyArray<string>;
}

/**
 * Where `character` can end when it starts at `at`: as itself, percent-encoded
 * however many times over, or a space as a form writes it. Each character is
 * matched by itself, so a value is found encoded in part, and one that begins
 * or ends like an escape is found whatever stands beside it.
 */
function endsOf(path: string, at: number, { text, bytes }: Character): number[] {
  const ends = bytes.reduce<number[]>(
    (starts, byte) => starts.flatMap((start) => endsOfByte(path, start, byte)),
    [at],
  );
  if (path.startsWith(text, at) || (text === " " && path[at] === "+")) ends.push(at + text.length);
  return ends;
}

/** Where `%`, any number of `25`, then `byte` can end: more than once for a `%` itself. */
function endsOfByte(path: string, at: number, byte: string): number[] {
  const ends: number[] = [];
  if (path[at] !== "%") return ends;
  for (let next = at + 1; ; next += 2) {
    const digits = path.slice(next, next + 2).toLowerCase();
    if (digits === byte) ends.push(next + 2);
    if (digits !== "25") return ends;
  }
}

function hexOf(text: string): string[] {
  return Array.from(Buffer.from(text), (byte) => byte.toString(16).padStart(2, "0"));
}

/** The ranges in order, those that overlap or touch made one. */
function merged(ranges: ReadonlyArray<Range>): Range[] {
  const out: Range[] = [];
  for (const { from, to } of R.sortBy(ranges, ({ from }) => from)) {
    const last = out.at(-1);
    if (last !== undefined && from <= last.to) last.to = Math.max(last.to, to);
    else out.push({ from, to });
  }
  return out;
}

/** What a URL parser makes of `value` written into a path as it is. */
function asPath(value: string): string {
  return URL.parse(`http://path.invalid/${value}`)?.pathname.slice(1) ?? "";
}
