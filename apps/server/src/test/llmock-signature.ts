import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LLMock, type MockServerOptions, type RecordConfig } from "@copilotkit/aimock";
import * as R from "remeda";

/**
 * Anthropic's thinking signatures and redacted thinking blocks are base64
 * whose bytes can hold a UUID in plain text, the same one in every recording
 * an account makes. Replay needs a signature, not that id, so a recording
 * keeps the one with the id zeroed.
 */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
/** aimock's fields for one signature, in a response and in its thinking blocks. */
const SIGNATURE_KEYS: ReadonlySet<string> = new Set(["reasoningSignature", "signature"]);

function maskSignature(signature: string): string {
  // latin1 maps each byte to one character and back.
  const bytes = Buffer.from(signature, "base64").toString("latin1");
  const masked = bytes.replace(UUID_RE, ZERO_UUID);
  return masked === bytes ? signature : Buffer.from(masked, "latin1").toString("base64");
}

/** A recorded fixture file's text with the ids inside its signatures zeroed. */
export function maskSignatureIds(fixtureJson: string): string {
  let changed = false;
  const mask = (value: string): string => {
    const masked = maskSignature(value);
    changed ||= masked !== value;
    return masked;
  };
  const fixture: unknown = JSON.parse(fixtureJson, (key, value: unknown) => {
    if (SIGNATURE_KEYS.has(key) && typeof value === "string") return mask(value);
    if (key === "redactedThinking" && Array.isArray(value)) {
      return value.map((data: unknown) => (typeof data === "string" ? mask(data) : data));
    }
    return value;
  });
  return changed ? JSON.stringify(fixture, null, 2) : fixtureJson;
}

/**
 * A recording llmock that masks its cassette when it stops. Not on each save:
 * the client sends a signature back to Anthropic, which refuses an altered
 * one, so the original has to serve the rest of the recording.
 */
export class RecordingLLMock extends LLMock {
  readonly #cassette: string;

  constructor(options: MockServerOptions, providers: RecordConfig["providers"], cassette: string) {
    super({ ...options, record: { providers, fixturePath: cassette } });
    this.#cassette = cassette;
  }

  override async stop(): Promise<void> {
    await super.stop();
    if (!existsSync(this.#cassette)) return;
    R.pipe(
      readdirSync(this.#cassette),
      R.filter((name) => name.endsWith(".json")),
      R.forEach((name) => {
        const path = join(this.#cassette, name);
        const recorded = readFileSync(path, "utf8");
        const masked = maskSignatureIds(recorded);
        if (masked !== recorded) writeFileSync(path, masked);
      }),
    );
  }
}
