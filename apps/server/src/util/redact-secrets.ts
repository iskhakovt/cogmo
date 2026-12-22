/**
 * Secrets masked in text before it leaves the process or is stored.
 *
 * Telegram's Bot API authenticates by path: a method call is
 * `<apiRoot>/bot<bot id>:<secret>/<method>` and a file download is
 * `<apiRoot>/file/bot<bot id>:<secret>/<file path>`. That URL is what HTTP
 * client instrumentation records as `url.full` / `url.path`, and what
 * node-fetch (grammY's HTTP client) writes into its error messages
 * (`request to <url> failed, reason: …`).
 *
 * Git and HTTP clients quote URLs that carry credentials in their userinfo,
 * and tool output, a prompt or a provider's error can carry a bare GitHub
 * token or an Anthropic, OpenAI or OpenRouter key.
 *
 * No shape is anchored on a word boundary, so one matches inside an
 * identifier too: a token can follow a letter, a digit or an underscore
 * (`MY_TOKEN_ghp_…`, a JSON-escaped `\nghp_…`, a colour code's `m`). Tokens
 * are told from words by their body instead. Each shape opens with a fixed
 * start (`://`, `gh[pousr]_`, `sk-ant-`, …) and no quantifier nests, so a pass
 * is linear; none spans whitespace, which is what `truncationSafeLength` rests
 * on.
 */

import * as R from "remeda";

/** What a Bot API token, or a secret known by value, is replaced with. */
const REDACTED = "<redacted>";

/**
 * A secret's shape, as regex sources: the `start` every match opens with and
 * the `rest`, neither matching whitespace. A match keeps its start and has
 * the rest replaced by `mask`.
 */
interface SecretShape {
  start: string;
  rest: string;
  mask: string;
}

const SECRET_SHAPES: ReadonlyArray<SecretShape> = [
  // A URL's userinfo under any scheme, up to the last `@` before the host: a
  // user, a password, either alone or empty. It stops at whitespace, at the
  // delimiters that end the authority (`/?#`), and at `"` and `\`, so it never
  // runs on through a JSON string's closing quote or escape into the rest of a
  // log line. The `/` ending each candidate keeps candidates from overlapping.
  { start: "://", rest: String.raw`[^\s/?#"\\]*@`, mask: "REDACTED@" },
  // A GitHub App installation token in its app-id-and-JWT form: the app id,
  // then base64url segments joined by `.`.
  { start: "ghs_", rest: String.raw`\d+_[A-Za-z0-9._-]{36,}`, mask: "REDACTED" },
  // GitHub's base62 tokens: personal (`ghp_`), OAuth (`gho_`), user-to-server
  // (`ghu_`), installation tokens in their base62 form (`ghs_`) and refresh
  // (`ghr_`), each 30 random characters and a 6-character checksum. A body
  // without `_` is what tells one from a word like `highs_and_lows`; 20
  // characters still masks one cut short of its checksum.
  { start: "gh[pousr]_", rest: "[A-Za-z0-9]{20,}", mask: "REDACTED" },
  // GitHub fine-grained tokens.
  { start: "github_pat_", rest: "[A-Za-z0-9_]{36,}", mask: "REDACTED" },
  // Anthropic API keys and OAuth tokens: a kind and version (`api03`,
  // `oat01`), then the secret.
  { start: "sk-ant-", rest: String.raw`[a-z]+\d+-[A-Za-z0-9_-]{20,}`, mask: "REDACTED" },
  // OpenAI project, service-account and admin keys: base64url either side of
  // `T3BlbkFJ` (base64 of "OpenAI"), which tells a key from a hyphenated word.
  // The run before it is bounded, so a candidate with no marker costs at most
  // that bound to reject.
  {
    start: "sk-(?:proj|svcacct|admin)-",
    rest: "[A-Za-z0-9_-]{20,100}T3BlbkFJ[A-Za-z0-9_-]*",
    mask: "REDACTED",
  },
  // OpenRouter API keys: 64 lowercase hex characters; 20 still masks one cut
  // short.
  { start: "sk-or-v1-", rest: "[0-9a-f]{20,}", mask: "REDACTED" },
  // A Bot API token as a path segment: `/bot`, the numeric bot id, a colon
  // and the secret's URL-safe base64 characters. The slash and the colon may
  // each be percent-encoded, in either case, as in a URL carried inside
  // another. Anchored on the slash so `bot` inside a longer segment doesn't
  // match, and host-agnostic so a self-hosted Bot API server (`apiRoot`) is
  // covered too. There is no trailing boundary: in running text a token can
  // be followed by any punctuation, and replacing a token-shaped prefix is
  // the safe failure.
  {
    start: "(?:/|%2[Ff])bot",
    rest: String.raw`\d+(?::|%3[Aa])[A-Za-z0-9_-]+`,
    mask: REDACTED,
  },
];

const MASKS = SECRET_SHAPES.map((shape) => ({
  pattern: new RegExp(`(${shape.start})${shape.rest}`, "g"),
  mask: shape.mask,
}));

/** A match in the original text: `[start, end)` and what replaces it. */
interface MaskedSpan {
  start: number;
  end: number;
  replacement: string;
}

/** Any shape's start. */
const SECRET_START = new RegExp(SECRET_SHAPES.map((shape) => shape.start).join("|"));

const WHITESPACE = /\s/;

/**
 * `text` with URL userinfo, GitHub tokens, Anthropic, OpenAI and OpenRouter
 * keys, and Bot API token path segments masked. Works on anything that may
 * embed them — a URL, an error message or stack, command output, a serialized
 * log line — and on its own output unchanged.
 *
 * Every shape matches the original text, and overlapping matches merge into
 * one span replaced as the earliest-starting match is: a key's body can hold
 * another shape's start, and masking one match first could cut the other
 * below its minimum length and leave the rest in clear.
 */
export function redactSecretsInText(text: string): string {
  const matches = R.pipe(
    MASKS,
    R.flatMap((mask) =>
      [...text.matchAll(mask.pattern)].map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
        replacement: `${match[1] ?? ""}${mask.mask}`,
      })),
    ),
    R.sortBy((span) => span.start),
  );
  const spans = matches.reduce<Array<MaskedSpan>>((merged, span) => {
    const last = merged.at(-1);
    if (last !== undefined && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
      return merged;
    }
    merged.push({ ...span });
    return merged;
  }, []);
  const masked = spans.reduce(
    (out, span) => ({
      text: `${out.text}${text.slice(out.end, span.start)}${span.replacement}`,
      end: span.end,
    }),
    { text: "", end: 0 },
  );
  return `${masked.text}${text.slice(masked.end)}`;
}

/**
 * How much of `text`, cut off at its end, can be kept for masking. A secret
 * the cut ran through can end too early to be recognised, however long it is.
 * It lies in the last whitespace-free run and opens with a shape's start, so
 * everything before the first start in that run is safe, and all of `text` is
 * when the run holds none.
 */
export function truncationSafeLength(text: string): number {
  let runStart = text.length;
  while (runStart > 0 && !WHITESPACE.test(text.charAt(runStart - 1))) runStart -= 1;
  const start = text.slice(runStart).search(SECRET_START);
  return start === -1 ? text.length : runStart + start;
}

/** What no secret holds, its start included: a URL's `/` is part of one. */
const SECRET_FREE = /[\s?#"\\]/;

/**
 * Where the text to keep for masking begins in `text`, cut off at its start. A
 * secret the cut ran through has lost the start it is recognised by, and ends
 * at the first character no shape holds; nothing is kept when there is none.
 */
export function truncationSafeStart(text: string): number {
  const end = text.search(SECRET_FREE);
  return end === -1 ? text.length : end + 1;
}

const ALPHANUMERIC = /^[A-Za-z0-9]$/;

/** `byte` as `%XX`, each hex letter in either case. */
function percentEncodedAnyCase(byte: number): string {
  const hex = byte.toString(16).toUpperCase().padStart(2, "0");
  return `%${hex.replace(/[A-F]/g, (letter) => `[${letter}${letter.toLowerCase()}]`)}`;
}

/**
 * A pattern for `secret` as text can carry it: raw, or with any character but
 * a letter or digit percent-encoded (UTF-8, either hex case), as in a URL.
 * For a secret known by value that no shape above recognises on its own, such
 * as a bot token an error's text echoes bare.
 */
export function literalSecretPattern(secret: string): RegExp {
  const encoder = new TextEncoder();
  const source = [...secret]
    .map((char) => {
      if (ALPHANUMERIC.test(char)) return char;
      const encoded = [...encoder.encode(char)].map(percentEncodedAnyCase).join("");
      return `(?:${RegExp.escape(char)}|${encoded})`;
    })
    .join("");
  return new RegExp(source, "g");
}

/** `text` with every match of each pattern masked. */
export function redactLiterals(text: string, patterns: Iterable<RegExp>): string {
  return [...patterns].reduce((out, pattern) => out.replace(pattern, REDACTED), text);
}
