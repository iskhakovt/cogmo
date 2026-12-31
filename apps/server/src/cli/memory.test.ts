import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { captureIo, fakeRunInTx, mockAgentStore } from "../test/factories.js";
import { FakeMemoryBank } from "../test/fake-memory-bank.js";
import { memoryCli } from "./memory.js";
import { EXIT_USAGE, runCli } from "./run.js";

const USER = "019d0000-0000-7000-8000-000000000001";
const OTHER = "019d0000-0000-7000-8000-000000000002";
const CURSOR = "019d0000-0000-7000-8000-00000000000a";
const LABELS = ["trust:first-party"];
const TURN = `observer:turn:${CURSOR}:0`;

let root: string;
let dir: string;
let bank: FakeMemoryBank;
let store: ReturnType<typeof mockAgentStore>;
let clock: number;

beforeEach(async () => {
  clock = Date.parse("2026-07-01T00:00:00Z");
  root = await mkdtemp(join(tmpdir(), "memory-cli-"));
  dir = join(root, "audit");
  bank = new FakeMemoryBank([
    {
      id: TURN,
      tags: LABELS,
      text: "the secret source",
      facts: [
        {
          id: "turn-fact",
          text: "the secret text",
          context: "the secret aside",
          entities: ["the secret; name", "another"],
        },
      ],
    },
    { id: "staged", tags: LABELS, facts: [{ id: "staged-fact", source: "live_retain" }] },
    { id: "classed", tags: [...LABELS, "profile_class:open"], facts: [{ id: "classed-fact" }] },
  ]);
  store = mockAgentStore({
    listUsers: vi.fn().mockResolvedValue([{ id: USER }]),
    listProfileClasses: vi
      .fn()
      .mockResolvedValue([{ name: "open", restricted: false, createdAt: new Date("2026-01-01") }]),
    listTurnSpeakers: vi.fn().mockResolvedValue(new Map([[CURSOR, ["profile-7"]]])),
  });
});

afterEach(() => rm(root, { recursive: true }));

async function run(...argv: string[]) {
  const { io, out, err } = captureIo();
  clock += 60_000;
  const cli = memoryCli(io, async () => ({
    runInTx: fakeRunInTx,
    store,
    bank,
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
      bank.tick();
    },
  }));
  const code = await runCli(cli, argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A document's reference, as a review of its group lists it. */
async function referenceOf(id: string): Promise<string> {
  const { out } = await run("audit", "--dir", dir);
  for (const line of out.split("\n")) {
    const [group] = line.split("\t");
    if (!/^[0-9a-f]{8}$/.test(group ?? "")) continue;
    const review = await run("review", "--dir", dir, "--group", group ?? "");
    const found = `${review.out}\n`.match(new RegExp(`^${id}@[0-9a-f]{12}`, "m"));
    await rm(join(dir, `review-${group}.txt`));
    if (found !== null) return found[0];
  }
  throw new Error(`no review lists ${id}`);
}

/** The group the last audit put a document in. */
async function groupOf(source: string): Promise<string> {
  const { out } = await run("audit", "--dir", dir);
  const line = out.split("\n").find((l) => l.split("\t")[5] === source && l.split("\t")[3] !== "-");
  return expectDefined(line?.split("\t")[0], `a group of ${source}`);
}

describe("cogmo memory audit", () => {
  it("saves the bank for the owner alone and lists groups without any text", async () => {
    const { code, out } = await run("audit", "--dir", dir);

    expect(code).toBe(0);
    expect(out).toContain("3 documents, 3 facts");
    expect(out).toContain("2 document(s) need a decision");
    expect(out).toContain("profile-7");
    expect(out).not.toContain("secret");
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, "inventory-1.json"))).mode & 0o777).toBe(0o600);
    expect(bank.calls).toEqual([]);
    expect(store.listTurnSpeakers).toHaveBeenCalledWith(expect.anything(), USER, [CURSOR]);
  });

  it("keeps every earlier inventory", async () => {
    await run("audit", "--dir", dir);
    const first = await readFile(join(dir, "inventory-1.json"), "utf8");
    await run("audit", "--dir", dir);
    expect(await readdir(dir)).toEqual(["inventory-1.json", "inventory-2.json"]);
    expect(await readFile(join(dir, "inventory-1.json"), "utf8")).toBe(first);
  });

  it("refuses a directory others can read", async () => {
    await mkdir(dir, { mode: 0o755 });
    const { code, err } = await run("audit", "--dir", dir);
    expect(code).toBe(1);
    expect(err).toContain("chmod 700");
    expect(await readdir(dir)).toEqual([]);
  });

  it("refuses a bank that is still changing", async () => {
    bank.retain({ id: "late", tags: LABELS, facts: [] });
    const { code, err } = await run("audit", "--dir", dir);
    expect(code).toBe(1);
    expect(err).toContain("Stop `cogmo serve`");
  });

  it("refuses a bank that a write changed as it was read", async () => {
    const read = bank.read.bind(bank);
    bank.read = async () => {
      const contents = await read();
      // Began and ended since the read, so no operation is left open.
      bank.retain({ id: "late", tags: LABELS, facts: [] });
      bank.tick();
      return contents;
    };
    const { code, err } = await run("audit", "--dir", dir);
    expect(code).toBe(1);
    expect(err).toContain("something writes to it");
    expect(await readdir(dir)).toEqual([]);
  });

  it("asks which user where there are several", async () => {
    vi.mocked(store.listUsers).mockResolvedValue([{ id: USER }, { id: OTHER }]);
    expect(await run("audit", "--dir", dir)).toMatchObject({
      code: 1,
      err: `error: there are several users, pick one with --user: ${USER}, ${OTHER}`,
    });
    expect((await run("audit", "--dir", dir, "--user", OTHER)).code).toBe(0);
    expect(store.listProfileClasses).toHaveBeenCalledWith(expect.anything(), OTHER);
  });
});

describe("cogmo memory review", () => {
  it("lists a group's documents and writes the text to a private new file", async () => {
    const group = await groupOf("conversation");

    const { code, out } = await run("review", "--dir", dir, "--group", group);

    expect(code).toBe(0);
    expect(out).toContain(TURN);
    expect(out).not.toContain("secret");
    const file = join(dir, `review-${group}.txt`);
    const text = await readFile(file, "utf8");
    for (const secret of [
      "the secret text",
      "the secret aside",
      'names: ["the secret; name","another"]',
      "the secret source",
    ]) {
      expect(text).toContain(secret);
    }
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await run("review", "--dir", dir, "--group", group)).toMatchObject({
      code: 1,
      err: `error: ${file} is there already`,
    });
  });

  it("refuses a document whose text isn't the audited one", async () => {
    const staged = await referenceOf("staged");
    bank.documents = bank.documents.map((d) => ({ ...d, contentHash: "hash of other" }));
    const { code, err } = await run("review", "--dir", dir, "--document", staged);
    expect(code).toBe(1);
    expect(err).toContain("changed since the audit: 1 (staged)");
    expect(await readdir(dir)).toEqual(["inventory-1.json"]);
  });

  it.each([
    { given: "neither a group nor a document", args: [] },
    { given: "both", args: ["--group", "g", "--document", "d"] },
  ])("refuses $given", async ({ args }) => {
    expect((await run("review", "--dir", dir, ...args)).code).toBe(EXIT_USAGE);
  });

  it("says when nothing was audited, and when nothing goes by the name", async () => {
    expect((await run("review", "--dir", dir, "--group", "g")).err).toContain("no audit in");
    await run("audit", "--dir", dir);
    expect((await run("review", "--dir", dir, "--group", "g")).err).toContain("no group g");
  });
});

describe("cogmo memory decide and repair", () => {
  it("repairs a bank once every document in doubt is decided", async () => {
    const group = await groupOf("conversation");
    expect((await run("repair", "--dir", dir)).err).toContain("no decision yet on 2");

    const decided = await run("decide", "--dir", dir, "--group", group, "--origin", "class:open");
    expect(decided.out).toBe("1 document(s): class:open. 1 document(s) still need a decision.");
    await run("decide", "--dir", dir, "--undecided", "--origin", "withhold");

    const preview = await run("repair", "--dir", dir);
    expect(preview).toMatchObject({ code: 0 });
    expect(preview.out).toContain("profile_class:open\t2\t2");
    expect(preview.out).toContain("withheld\t1\t1");
    expect(bank.calls).toEqual([]);

    const repaired = await run("repair", "--dir", dir, "--apply");
    expect(repaired).toMatchObject({ code: 0, err: "" });
    expect(Object.fromEntries(bank.facts.map((f) => [f.id, f.tags]))).toEqual({
      "turn-fact": [...LABELS, "profile_class:open"],
      "staged-fact": LABELS,
      "classed-fact": [...LABELS, "profile_class:open"],
    });
    expect(JSON.parse(await readFile(join(dir, "withheld.json"), "utf8"))).toMatchObject({
      factIds: ["staged-fact"],
    });

    // Another run of the same audit rebuilds nothing; one after a new audit does.
    const clears = () => bank.calls.filter((c) => c === "clear").length;
    expect((await run("repair", "--dir", dir, "--apply")).code).toBe(0);
    expect(clears()).toBe(1);
    await run("audit", "--dir", dir);
    expect((await run("repair", "--dir", dir, "--apply")).code).toBe(0);
    expect(clears()).toBe(2);
  });

  it("records as stored what cogmo would retain again, and says so", async () => {
    const item = (fact: string) => ({
      fact,
      network: "world" as const,
      compartment: "personal",
      trust: "first-party" as const,
      evidence: fact,
    });
    vi.mocked(store.listOwedTurns).mockResolvedValue([
      {
        id: "turn-1",
        cursor: CURSOR,
        extraction: {
          phase: "memories",
          runId: "run",
          profileId: "profile-1",
          profileClass: null,
          seesUserRules: true,
          items: [item("stored"), item("stored too"), item("never sent")],
          dropped: { noEvidence: 0 },
        },
      },
    ]);
    vi.mocked(store.applyRetainedTurns).mockResolvedValue(1);
    await run("audit", "--dir", dir);
    await run("decide", "--dir", dir, "--undecided", "--origin", "withhold");
    await run("repair", "--dir", dir);
    expect(store.applyRetainedTurns).not.toHaveBeenCalled();

    const { out } = await run("repair", "--dir", dir, "--apply");

    expect(out).toContain("Marked 1 turn(s) and 0 staged row(s) as stored");
    expect(store.applyRetainedTurns).toHaveBeenCalledWith(expect.anything(), { ids: ["turn-1"] });
    // What Hindsight never took goes to the private directory, not the terminal.
    expect(out).not.toContain("never sent");
    const unsent = await readFile(join(dir, "unsent-1.json"), "utf8");
    expect(unsent).toContain("never sent");
  });

  it("asks again about a document that changed after the repair, whose label is the repair's", async () => {
    const turn = await referenceOf(TURN);
    await run("decide", "--dir", dir, "--undecided", "--origin", "withhold");
    await run("decide", "--dir", dir, "--document", turn, "--origin", "unclassed");
    expect((await run("repair", "--dir", dir, "--apply")).code).toBe(0);
    bank.facts = bank.facts.map((f) =>
      f.id === "turn-fact" || f.id === "classed-fact" ? { ...f, text: "edited" } : f,
    );

    const { out } = await run("audit", "--dir", dir);

    expect(out).toContain("2 document(s) need a decision");
    expect(out.match(/changed_since_decision/g)).toHaveLength(2);
    expect((await run("repair", "--dir", dir, "--apply")).err).toContain("no decision yet on 2");
  });

  it("doesn't take a decision for a document that another audit found changed since its review", async () => {
    const staged = await referenceOf("staged");
    bank.facts = bank.facts.map((f) => (f.id === "staged-fact" ? { ...f, text: "edited" } : f));
    await run("audit", "--dir", dir);
    for (const name of [staged, "staged"]) {
      const decided = await run(
        "decide",
        "--dir",
        dir,
        "--document",
        name,
        "--origin",
        "unclassed",
      );
      expect(decided).toMatchObject({ code: 1 });
      expect(decided.err).toContain(`no document ${name}`);
    }
    expect((await readdir(dir)).filter((f) => f.startsWith("decision"))).toEqual([]);
  });

  it("goes on after a run killed as it wrote", async () => {
    await run("audit", "--dir", dir);
    await run("decide", "--dir", dir, "--undecided", "--origin", "withhold");
    for (const file of ["repair.json", "decision-2.json", "withheld.json", "inventory-2.json"]) {
      await writeFile(join(dir, `.${file}.draft`), '{"takenAt', { mode: 0o600 });
    }
    expect((await run("repair", "--dir", dir, "--apply")).code).toBe(0);
    await run("audit", "--dir", dir);
    expect((await run("repair", "--dir", dir, "--apply")).code).toBe(0);
  });

  it("shows a decision in the next audit", async () => {
    const staged = await referenceOf("staged");
    await run("decide", "--dir", dir, "--document", staged, "--origin", "withhold");
    const { out } = await run("audit", "--dir", dir);
    expect(out).toContain("1 document(s) need a decision");
    expect(out.split("\n").find((l) => l.includes("live_retain"))).toMatch(/\twithhold$/);
  });

  it.each([
    {
      why: "a class that doesn't exist",
      args: ["--document", "staged", "--origin", "class:x"],
      code: 1,
    },
    {
      why: "an origin it can't read",
      args: ["--document", "staged", "--origin", "x"],
      code: EXIT_USAGE,
    },
    {
      why: "an origin for whatever is left",
      args: ["--undecided", "--origin", "unclassed"],
      code: EXIT_USAGE,
    },
    {
      why: "two selections",
      args: ["--undecided", "--document", "staged", "--origin", "withhold"],
      code: EXIT_USAGE,
    },
    { why: "no selection", args: ["--origin", "withhold"], code: EXIT_USAGE },
  ])("refuses to decide $why", async ({ args, code }) => {
    await run("audit", "--dir", dir);
    expect((await run("decide", "--dir", dir, ...args)).code).toBe(code);
    expect(await readdir(dir)).toEqual(["inventory-1.json"]);
  });

  it("exits nonzero and names what is wrong when the bank doesn't verify", async () => {
    await run("audit", "--dir", dir);
    await run("decide", "--dir", dir, "--undecided", "--origin", "withhold");
    expect((await run("repair", "--dir", dir, "--apply")).code).toBe(0);
    await rm(join(dir, "withheld.json"));
    bank.observations.push({ id: "orphan", text: "x", tags: [], sourceIds: [] });

    const { code, err } = await run("repair", "--dir", dir, "--apply");

    expect(code).toBe(1);
    expect(err).toContain("observation_sources: 1 (orphan)");
    expect(await readdir(dir)).not.toContain("withheld.json");
  });

  it("exits nonzero when Hindsight doesn't finish in time", async () => {
    await run("audit", "--dir", dir);
    await run("decide", "--dir", dir, "--undecided", "--origin", "withhold");
    bank.stuck = true;

    const { code, err } = await run("repair", "--dir", dir, "--apply", "--timeout-minutes", "1");

    expect(code).toBe(1);
    expect(err).toContain("1 operation(s) open, 3 fact(s) waiting, 0 failed");
  });

  it("refuses files it didn't write", async () => {
    await run("audit", "--dir", dir);
    await writeFile(join(dir, "decision-1.json"), "{}");
    expect((await run("repair", "--dir", dir)).err).toContain("decision-1.json is not a file");
    await writeFile(join(dir, "inventory-2.json"), "nonsense");
    expect((await run("repair", "--dir", dir)).err).toContain("inventory-2.json is not a file");
  });
});
