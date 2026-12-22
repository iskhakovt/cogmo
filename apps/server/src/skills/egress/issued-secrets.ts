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
  const { bytes, starts } = decoded(path);
  const written = Buffer.from(path, "utf16le");
  const ranges = values.flatMap((value) => [
    ...occurrences(written, Buffer.from(value, "utf16le")).map(({ from, to }) => ({
      from: from / 2,
      to: to / 2,
    })),
    ...[Buffer.from(value, "utf8"), decoded(asPath(value)).bytes]
      .flatMap((wanted) => occurrences(bytes, wanted))
      .map(({ from, to }) => ({ from: starts[from] ?? 0, to: starts[to] ?? path.length })),
  ]);
  const { text, at } = merged(ranges).reduce(
    (done, { from, to }) => ({ text: `${done.text}${path.slice(done.at, from)}{{raw}}`, at: to }),
    { text: "", at: 0 },
  );
  return text + path.slice(at);
}

/** Every place `wanted` is in `bytes`, overlapping ones included. */
function occurrences(bytes: Buffer, wanted: Buffer): Range[] {
  const found: Range[] = [];
  if (wanted.length === 0) return found;
  for (let at = bytes.indexOf(wanted); at !== -1; at = bytes.indexOf(wanted, at + 1)) {
    found.push({ from: at, to: at + wanted.length });
  }
  return found;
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

/** The bytes `path` stands for, and where in it each one starts. */
function decoded(path: string): { bytes: Buffer; starts: number[] } {
  const bytes: number[] = [];
  const starts: number[] = [];
  for (const { 0: token, index } of path.matchAll(/%[0-9a-f]{2}|./gisu)) {
    const own =
      token.length === 3 && token.startsWith("%")
        ? [Number.parseInt(token.slice(1), 16)]
        : Buffer.from(token);
    for (const byte of own) {
      bytes.push(byte);
      starts.push(index);
    }
  }
  return { bytes: Buffer.from(bytes), starts };
}
