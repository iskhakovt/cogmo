#!/usr/bin/env tsx
/**
 * Interactive console for cogmo, a Direct client over `/api/direct/`
 * (design/transport/direct-ingress.md): each line is accepted under its own
 * idempotency key, and replies are read from the client's feed.
 *
 * Usage:
 *   pnpm console
 *   echo "hello" | pnpm console   # replies to each piped line, then exits;
 *                                 # nonzero if a line went unanswered
 *   /new                          # close the session: the next line opens a new conversation
 *
 * Requires:
 *   COGMO_DIRECT_TOKEN — a token from `cogmo direct-client add <name>`
 *   COGMO_URL — cogmo's web port (default: http://localhost:9090)
 */
import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { match } from "ts-pattern";
import {
  CONSOLE_TURN_TIMEOUT_MS,
  type ConsoleSession,
  DirectConsole,
  type LineOutcome,
} from "../src/transport/direct/console-session.js";
import { DirectHttpClient } from "../src/transport/direct/http-client.js";

/** The console's address: one conversation, resumed across runs until `/new` or the idle timeout. */
const ADDRESS = "console";

const COGMO_URL = process.env.COGMO_URL ?? "http://localhost:9090";
const TOKEN = process.env.COGMO_DIRECT_TOKEN;

/** Why a line went unanswered, for the operator. */
function describe(outcome: LineOutcome): string | null {
  return match(outcome)
    .with({ kind: "answered" }, () => null)
    .with({ kind: "failed" }, { kind: "interrupted" }, () => null)
    .with({ kind: "timed_out" }, () => "(timeout — no reply received)")
    .with({ kind: "unauthorized" }, () => "(the token was refused: rotated, revoked or unknown)")
    .with({ kind: "refused" }, ({ error }) => `(the server refused the message: ${error.kind})`)
    .exhaustive();
}

async function main() {
  if (TOKEN === undefined || TOKEN === "") {
    console.error("COGMO_DIRECT_TOKEN is unset: run `cogmo direct-client add <name>` for one.");
    process.exit(2);
  }
  const directConsole: ConsoleSession = new DirectConsole({
    api: new DirectHttpClient(COGMO_URL, TOKEN, fetch),
    address: ADDRESS,
    print: (line) => console.log(line),
    sleep: (ms) => sleep(ms),
    now: () => Date.now(),
    newKey: () => randomUUID(),
    timeout: (ms) => AbortSignal.timeout(ms),
  });

  const caughtUp = await directConsole.catchUp(Date.now() + CONSOLE_TURN_TIMEOUT_MS);
  if (caughtUp.isErr()) {
    console.error(describe(caughtUp.error) ?? "(could not read the reply feed)");
    process.exit(1);
  }
  if (caughtUp.value.skipped > 0) {
    console.log(`(skipped ${caughtUp.value.skipped} earlier feed entries)`);
  }
  match(caughtUp.value)
    .with({ kind: "complete" }, () => {})
    .with({ kind: "incomplete", reason: "deadline" }, () =>
      console.log("(the feed kept growing: entries after those print with your next line)"),
    )
    .with({ kind: "incomplete", reason: "unreachable" }, () =>
      console.log(
        "(the server stopped answering the catch-up read: entries after those print with your next line)",
      ),
    )
    .exhaustive();

  /** Resolves whether the line was answered; `/new` is answered once the session is closed. */
  async function send(text: string): Promise<boolean> {
    if (text === "/new") {
      const closed = await directConsole.newConversation();
      if (closed.isErr()) {
        console.log(`${describe(closed.error) ?? "(could not close the session)"}\n`);
        return false;
      }
      console.log("New conversation started.\n");
      return true;
    }
    process.stdout.write("...");
    const outcome = await directConsole.send(text);
    process.stdout.write("\r");
    const note = describe(outcome);
    if (note !== null) console.log(note);
    console.log("");
    return match(outcome)
      .with({ kind: "answered" }, () => true)
      .with({ kind: "unauthorized" }, () => bye(1))
      .with(
        { kind: "failed" },
        { kind: "interrupted" },
        { kind: "timed_out" },
        { kind: "refused" },
        () => false,
      )
      .exhaustive();
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "> ",
  });
  // readline throws on a prompt after `close`.
  let inputEnded = false;
  rl.on("close", () => {
    inputEnded = true;
  });
  let unanswered = false;
  // Ctrl+C leaves at once; the end of input (Ctrl+D, a drained pipe) waits
  // for the reply in flight. readline keeps the terminal raw while it listens,
  // so Ctrl+C never kills the process.
  rl.on("SIGINT", () => bye(unanswered ? 1 : 0));

  rl.prompt();

  // One line at a time, each after the previous reply. The loop ends after
  // the reply to the last line, so `echo msg | pnpm console` prints it.
  for await (const line of rl) {
    const text = line.trim();
    if (text) {
      const answered = await send(text);
      if (!answered) unanswered = true;
    }
    if (!inputEnded) rl.prompt();
  }
  bye(unanswered ? 1 : 0);
}

function bye(exitCode: number): never {
  console.log("\nBye.");
  process.exit(exitCode);
}

main().catch((err: unknown) => {
  console.error("Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
