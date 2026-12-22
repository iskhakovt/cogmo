/**
 * The raw secret values `ctx.secrets.get` gave each run in flight, so the
 * audit can keep them out of a request's path (design/skills.md → Egress
 * proxy → Substitution).
 */
export class IssuedSecrets {
  readonly #byRun = new Map<string, Set<string>>();

  issue(runId: string, value: string): void {
    if (value === "") return;
    this.#byRun.set(runId, (this.#byRun.get(runId) ?? new Set()).add(value));
  }

  /** The run ended. */
  forget(runId: string): void {
    this.#byRun.delete(runId);
  }

  /** `path` with `{{raw}}` for each value issued to the run, however it is percent-encoded. */
  redact(runId: string, path: string): string {
    // Longest first, so a value that contains another leaves nothing of itself.
    const values = [...(this.#byRun.get(runId) ?? [])].sort((a, b) => b.length - a.length);
    return values.reduce(redactValue, path);
  }
}

function redactValue(path: string, value: string): string {
  const { bytes, starts } = decoded(path);
  const wanted = Buffer.from(value, "utf8");
  const at = bytes.indexOf(wanted);
  if (at === -1) return path;
  const from = starts[at] ?? 0;
  const to = starts[at + wanted.length] ?? path.length;
  return `${path.slice(0, from)}{{raw}}${redactValue(path.slice(to), value)}`;
}

/** The bytes `path` stands for, and where in it each one starts. */
function decoded(path: string): { bytes: Buffer; starts: number[] } {
  const bytes: number[] = [];
  const starts: number[] = [];
  for (const { 0: token, index } of path.matchAll(/%[0-9a-f]{2}|./gisu)) {
    const own = token.length === 3 ? [Number.parseInt(token.slice(1), 16)] : Buffer.from(token);
    for (const byte of own) {
      bytes.push(byte);
      starts.push(index);
    }
  }
  return { bytes: Buffer.from(bytes), starts };
}
