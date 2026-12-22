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

/** A text's bytes, and where in the text each one starts. */
interface Reading {
  bytes: ReadonlyArray<number>;
  starts: ReadonlyArray<number>;
}

/**
 * Every spelling of a value is looked for in the path as written, decoded
 * once, and decoded until no escape is left: a skill may encode a value
 * whole, in part or not at all, and a value may itself hold escapes, or end
 * in one the path completes.
 */
function redactValues(path: string, values: ReadonlyArray<string>): string {
  const spellings = R.unique(values.flatMap((value) => [value, asPath(value)]));
  const written = asWritten(path);
  const ranges = [
    ...found(path, written, spellings.map(asWritten)),
    ...found(path, decodedOnce(written), spellings.map(asWritten)),
    ...found(
      path,
      decodedFully(written),
      spellings.map((spelling) => decodedFully(asWritten(spelling))),
    ),
  ];
  const { text, at } = merged(ranges).reduce(
    (done, { from, to }) => ({ text: `${done.text}${path.slice(done.at, from)}{{raw}}`, at: to }),
    { text: "", at: 0 },
  );
  return text + path.slice(at);
}

/** Where in `path` a reading of it holds one of `wanted`. */
function found(path: string, reading: Reading, wanted: ReadonlyArray<Reading>): Range[] {
  const bytes = Buffer.from(reading.bytes);
  return wanted
    .flatMap((value) => occurrences(bytes, Buffer.from(value.bytes)))
    .map(({ from, to }) => ({
      from: reading.starts[from] ?? 0,
      to: reading.starts[to] ?? path.length,
    }));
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

function asWritten(text: string): Reading {
  const bytes: number[] = [];
  const starts: number[] = [];
  let start = 0;
  for (const character of text) {
    for (const byte of Buffer.from(character)) {
      bytes.push(byte);
      starts.push(start);
    }
    start += character.length;
  }
  return { bytes, starts };
}

function decodedOnce({ bytes, starts }: Reading): Reading {
  const out: { bytes: number[]; starts: number[] } = { bytes: [], starts: [] };
  for (let i = 0; i < bytes.length; ) {
    const byte = escaped(bytes, i);
    out.bytes.push(byte ?? bytes[i] ?? 0);
    out.starts.push(starts[i] ?? 0);
    i += byte === null ? 1 : 3;
  }
  return out;
}

/** An escape that decoding completes is decoded too, in one pass. */
function decodedFully({ bytes, starts }: Reading): Reading {
  const out: { bytes: number[]; starts: number[] } = { bytes: [], starts: [] };
  for (const [i, next] of bytes.entries()) {
    out.bytes.push(next);
    out.starts.push(starts[i] ?? 0);
    for (
      let byte = escaped(out.bytes, out.bytes.length - 3);
      byte !== null;
      byte = escaped(out.bytes, out.bytes.length - 3)
    ) {
      out.bytes.splice(-3, 3, byte);
      out.starts.splice(-2, 2);
    }
  }
  return out;
}

/** The byte an escape at `at` stands for, or null when none is there. */
function escaped(bytes: ReadonlyArray<number>, at: number): number | null {
  if (bytes[at] !== PERCENT) return null;
  const high = hexDigit(bytes[at + 1]);
  const low = hexDigit(bytes[at + 2]);
  return high === null || low === null ? null : high * 16 + low;
}

const PERCENT = 0x25;

function hexDigit(byte: number | undefined): number | null {
  const digit = byte === undefined ? Number.NaN : Number.parseInt(String.fromCharCode(byte), 16);
  return Number.isNaN(digit) ? null : digit;
}
