/**
 * What a skill returned, as a message to its user (design/skills-runs.md →
 * Scheduled results): whether there is anything to send, and its text.
 */

import * as R from "remeda";
import {
  literalSecretPattern,
  redactLiterals,
  redactSecretsInText,
} from "../util/redact-secrets.js";
import { fitTo } from "../util/string.js";

/** {@link hasResult}'s rule, for whoever plans or writes a skill. */
export const NOTHING_TO_REPORT =
  "A run that returns nothing, as `null`, an empty string or only empty fields, sends nothing.";

/** The stored text's limit; a channel applies its own to what it shows. */
export const SKILL_RESULT_MAX_CHARS = 20_000;

/**
 * Whether a run's output is something to tell the user. `null`, a blank
 * string, and a list or object whose values are all nothing are nothing; every
 * number and boolean is something.
 */
export function hasResult(output: unknown): boolean {
  if (output === null || output === undefined) return false;
  if (typeof output === "string") return output.trim() !== "";
  if (typeof output === "object") return Object.values(output).some(hasResult);
  return true;
}

/**
 * `output` as the message's text: a string as it is; an object as a
 * `name: value` line per field that holds something, or the lone field's value;
 * a list as an item a line; anything inside those as JSON. `secrets` are the
 * values masked in it, with whatever is recognisably a secret, before the cut.
 */
export function renderSkillResult(output: unknown, secrets: ReadonlyArray<string>): string {
  const mask = secretMask(secrets);
  // Each string first: JSON escapes could split a secret from its literal.
  // Then the text, where a number can hold one.
  return fitTo(mask(resultText(mapStrings(output, mask))), SKILL_RESULT_MAX_CHARS);
}

function resultText(output: unknown): string {
  if (typeof output !== "object" || output === null) return scalarText(output);
  if (Array.isArray(output)) return output.filter(hasResult).map(scalarText).join("\n");
  const fields = Object.entries(output).filter(([, value]) => hasResult(value));
  const [first] = fields;
  if (first !== undefined && fields.length === 1) return resultText(first[1]);
  return fields.map(([name, value]) => `${name}: ${scalarText(value)}`).join("\n");
}

function scalarText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** `value` with every string in it mapped, field names too. */
function mapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (typeof value === "object" && value !== null) {
    const mapped = new Map<string, unknown>();
    for (const [name, item] of Object.entries(value)) {
      // Two names can map to one, as two secrets do; each keeps its value.
      let unique = map(name);
      for (let n = 2; mapped.has(unique); n += 1) unique = `${map(name)} (${n})`;
      mapped.set(unique, mapStrings(item, map));
    }
    return Object.fromEntries(mapped);
  }
  return value;
}

function secretMask(secrets: ReadonlyArray<string>): (text: string) => string {
  // Longest first, so a secret that holds another is masked whole. An empty
  // literal would match between every two characters.
  const patterns = R.pipe(
    secrets,
    R.map((secret) => secret.trim()),
    R.filter((secret) => secret !== ""),
    R.unique(),
    R.sortBy([(secret) => secret.length, "desc"]),
    R.map(literalSecretPattern),
  );
  return (text) => redactSecretsInText(redactLiterals(text, patterns));
}
