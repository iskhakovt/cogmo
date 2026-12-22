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
  const written = Array.from(wanted, inAnyEncoding).join("");
  return Array.from(path.matchAll(new RegExp(`(?=(${written}))`, "gu")), ({ 1: match, index }) => ({
    from: index,
    to: index + (match?.length ?? 0),
  }));
}

/**
 * A pattern for `character` as itself or percent-encoded, however many times
 * over. Each is matched by itself, so a value is found encoded in part, and
 * one that begins or ends like an escape is found whatever stands beside it.
 */
function inAnyEncoding(character: string): string {
  const encoded = Array.from(Buffer.from(character), (byte) => {
    const digits = byte.toString(16).padStart(2, "0");
    return `%(?:25)*${digits.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`)}`;
  }).join("");
  return `(?:${encoded}|\\u{${(character.codePointAt(0) ?? 0).toString(16)}})`;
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
