/**
 * The owner's private directory of one audit: numbered inventories and
 * decisions, never overwritten, and the texts and results written on request.
 * Its files hold memory text, so only the owner of the process can read them.
 */

import { randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import { type Decision, DecisionSchema } from "./decisions.js";
import { type Inventory, InventorySchema } from "./inventory.js";

export type AuditDirError =
  | { kind: "no_audit"; dir: string }
  /** Other users of the machine can read the directory. */
  | { kind: "not_private"; dir: string }
  | { kind: "unreadable"; file: string }
  | { kind: "exists"; file: string };

type Series = "inventory" | "decision" | "unsent";
const PROGRESS = "repair.json";

/** Kept for one audit: after another, whatever was cleared before it may have been restored. */
const ProgressSchema = z.object({ takenAt: z.iso.datetime(), observationsCleared: z.boolean() });
type Progress = z.infer<typeof ProgressSchema>;

export class AuditDir {
  readonly #dir: string;

  private constructor(dir: string) {
    this.#dir = dir;
  }

  /** Open `dir`, or create it, for the process's own user alone. */
  static async create(dir: string): Promise<Result<AuditDir, AuditDirError>> {
    const made = await mkdir(dir, { recursive: true, mode: 0o700 });
    // `mkdir` applies the umask, which can only take rights away.
    if (made !== undefined) await chmod(dir, 0o700);
    return AuditDir.open(dir);
  }

  static async open(dir: string): Promise<Result<AuditDir, AuditDirError>> {
    const info = await stat(dir).catch(missing);
    if (info === null || !info.isDirectory()) return err({ kind: "no_audit", dir });
    if ((info.mode & 0o077) !== 0) return err({ kind: "not_private", dir });
    return ok(new AuditDir(dir));
  }

  /** Save an inventory beside the earlier ones; its file's name. */
  async saveInventory(inventory: Inventory): Promise<string> {
    return this.#writeNext("inventory", inventory);
  }

  async latestInventory(): Promise<Result<Inventory, AuditDirError>> {
    const last = (await this.#numbered("inventory")).at(-1);
    if (last === undefined) return err({ kind: "no_audit", dir: this.#dir });
    return this.#read(`inventory-${last}.json`, InventorySchema);
  }

  async appendDecision(decision: Decision): Promise<void> {
    await this.#writeNext("decision", decision);
  }

  /** Save facts a repair keeps cogmo from retaining; their file's name. */
  async saveUnsent(facts: ReadonlyArray<unknown>): Promise<string> {
    return this.#writeNext("unsent", facts);
  }

  async decisions(): Promise<Result<ReadonlyArray<Decision>, AuditDirError>> {
    const decisions: Decision[] = [];
    for (const n of await this.#numbered("decision")) {
      const decision = await this.#read(`decision-${n}.json`, DecisionSchema);
      if (decision.isErr()) return err(decision.error);
      decisions.push(decision.value);
    }
    return ok(decisions);
  }

  /** Write `text` to a file that doesn't exist yet; its path. */
  async writeText(file: string, text: string): Promise<Result<string, AuditDirError>> {
    try {
      await this.#writeNew(file, text);
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
      return err({ kind: "exists", file: join(this.#dir, file) });
    }
    return ok(join(this.#dir, file));
  }

  async repairProgress(): Promise<Result<Progress | null, AuditDirError>> {
    const text = await readFile(join(this.#dir, PROGRESS), "utf8").catch(missing);
    return text === null ? ok(null) : this.#parse(PROGRESS, ProgressSchema, text);
  }

  async saveRepairProgress(progress: Progress): Promise<void> {
    await this.writeResult(PROGRESS, progress);
  }

  /** Write a repair's result over the last one's; its path. */
  async writeResult(file: string, value: unknown): Promise<string> {
    await this.#replace(file, `${JSON.stringify(value, null, 1)}\n`);
    return join(this.#dir, file);
  }

  /** The numbers of a series' files, in order. */
  async #numbered(series: Series): Promise<number[]> {
    const name = new RegExp(`^${series}-(\\d+)\\.json$`);
    return (await readdir(this.#dir))
      .flatMap((f) => {
        const n = f.match(name)?.[1];
        return n === undefined ? [] : [Number(n)];
      })
      .sort((a, b) => a - b);
  }

  /** Write the next file of a series; its path. A number another process took is passed over. */
  async #writeNext(series: Series, value: unknown): Promise<string> {
    for (;;) {
      const next = ((await this.#numbered(series)).at(-1) ?? 0) + 1;
      const written = await this.writeText(
        `${series}-${next}.json`,
        JSON.stringify(value, null, 1),
      );
      if (written.isOk()) return written.value;
    }
  }

  async #read<T>(file: string, schema: z.ZodType<T>): Promise<Result<T, AuditDirError>> {
    return this.#parse(file, schema, await readFile(join(this.#dir, file), "utf8"));
  }

  // Every file appears whole: a process killed as it writes leaves only a draft.

  /** Write a file that must not exist yet. */
  async #writeNew(file: string, text: string): Promise<void> {
    const draft = await this.#draft(file, text);
    await link(draft, join(this.#dir, file)).finally(() => rm(draft));
  }

  async #replace(file: string, text: string): Promise<void> {
    await rename(await this.#draft(file, text), join(this.#dir, file));
  }

  async #draft(file: string, text: string): Promise<string> {
    // Two commands may write the same file at once.
    const draft = join(this.#dir, `.${file}.${randomUUID()}.draft`);
    await writeFile(draft, text, { mode: 0o600, flag: "wx" });
    return draft;
  }

  #parse<T>(file: string, schema: z.ZodType<T>, text: string): Result<T, AuditDirError> {
    try {
      const parsed = schema.safeParse(JSON.parse(text));
      if (parsed.success) return ok(parsed.data);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return err({ kind: "unreadable", file: join(this.#dir, file) });
  }
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function missing(error: unknown): null {
  if (isErrno(error, "ENOENT")) return null;
  throw error;
}
