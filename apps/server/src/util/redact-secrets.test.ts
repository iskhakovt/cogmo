import { describe, expect, it } from "vitest";
import {
  literalSecretPattern,
  redactLiterals,
  redactSecretsInText,
  truncationSafeLength,
  truncationSafeStart,
} from "./redact-secrets.js";

/** What a token-shaped path segment becomes. */
const REDACTED_BOT_SEGMENT = "bot<redacted>";

/** Shaped like a Bot API token (numeric id, colon, URL-safe base64), but not one. */
const FAKE_SECRET = "AAFake-TokenForTests_0123456789abcdef";
const FAKE_TOKEN = `123456789:${FAKE_SECRET}`;

describe("redactSecretsInText", () => {
  it.each([
    [
      "a Bot API method URL",
      `https://api.telegram.org/bot${FAKE_TOKEN}/sendPhoto`,
      `https://api.telegram.org/${REDACTED_BOT_SEGMENT}/sendPhoto`,
    ],
    [
      "a file download URL",
      `https://api.telegram.org/file/bot${FAKE_TOKEN}/photos/file_7.jpg`,
      `https://api.telegram.org/file/${REDACTED_BOT_SEGMENT}/photos/file_7.jpg`,
    ],
    [
      "a path alone, as url.path carries it",
      `/bot${FAKE_TOKEN}/getUpdates`,
      `/${REDACTED_BOT_SEGMENT}/getUpdates`,
    ],
    [
      "a self-hosted Bot API server",
      `http://127.0.0.1:8081/bot${FAKE_TOKEN}/getMe`,
      `http://127.0.0.1:8081/${REDACTED_BOT_SEGMENT}/getMe`,
    ],
    [
      "a percent-encoded colon",
      `https://api.telegram.org/bot123456789%3A${FAKE_SECRET}/getMe`,
      `https://api.telegram.org/${REDACTED_BOT_SEGMENT}/getMe`,
    ],
    [
      "a percent-encoded slash",
      `https%3A%2F%2Fapi.telegram.org%2Fbot123456789%3A${FAKE_SECRET}%2FgetMe`,
      `https%3A%2F%2Fapi.telegram.org%2F${REDACTED_BOT_SEGMENT}%2FgetMe`,
    ],
    [
      "a lowercase percent-encoded slash",
      `https%3a%2f%2fapi.telegram.org%2fbot123456789%3a${FAKE_SECRET}%2fgetMe`,
      `https%3a%2f%2fapi.telegram.org%2f${REDACTED_BOT_SEGMENT}%2fgetMe`,
    ],
    [
      "a URL carried in another's query",
      `https://proxy.local/?target=https%3A%2F%2Fapi.telegram.org%2Fbot${FAKE_TOKEN}%2FgetUpdates`,
      `https://proxy.local/?target=https%3A%2F%2Fapi.telegram.org%2F${REDACTED_BOT_SEGMENT}%2FgetUpdates`,
    ],
    [
      "a token as the last segment",
      `https://api.telegram.org/bot${FAKE_TOKEN}`,
      `https://api.telegram.org/${REDACTED_BOT_SEGMENT}`,
    ],
    [
      "a token followed by punctuation",
      `invalid json response body at https://api.telegram.org/bot${FAKE_TOKEN}.`,
      `invalid json response body at https://api.telegram.org/${REDACTED_BOT_SEGMENT}.`,
    ],
    [
      "node-fetch's error message",
      `request to https://api.telegram.org/bot${FAKE_TOKEN}/getUpdates failed, reason: socket hang up`,
      `request to https://api.telegram.org/${REDACTED_BOT_SEGMENT}/getUpdates failed, reason: socket hang up`,
    ],
    [
      "a serialized log line, more than once",
      `{"msg":"x","err":{"message":"request to https://api.telegram.org/bot${FAKE_TOKEN}/a failed","stack":"FetchError: request to https://api.telegram.org/bot${FAKE_TOKEN}/a failed"}}`,
      `{"msg":"x","err":{"message":"request to https://api.telegram.org/${REDACTED_BOT_SEGMENT}/a failed","stack":"FetchError: request to https://api.telegram.org/${REDACTED_BOT_SEGMENT}/a failed"}}`,
    ],
  ])("redacts the token in %s", (_label, input, expected) => {
    const output = redactSecretsInText(input);
    expect(output).toBe(expected);
    expect(output).not.toContain(FAKE_SECRET);
  });

  it.each([
    ["an unrelated URL", "https://api.anthropic.com/v1/messages?beta=true"],
    ["a Bot API URL with no token", "https://api.telegram.org/"],
    ["a `bot` segment without an id", "https://example.com/bot/status"],
    ["a `bot<id>` segment without a secret", "https://example.com/bot123/x"],
    ["an empty secret", "https://example.com/bot123:/x"],
    ["`bot` inside a longer segment", "https://example.com/robot123:abc/x"],
    ["a word starting with bot", "https://example.com/botanist/1:2"],
    ["a capitalised segment", `https://example.com/BOT${FAKE_TOKEN}/x`],
    ["`bot` inside a longer encoded segment", "https%3A%2F%2Fexample.com%2Frobot123%3Aabc"],
    ["an encoded word starting with bot", "https%3A%2F%2Fexample.com%2Fbotanist%2F1%3A2"],
    ["an encoded capitalised segment", `https%3A%2F%2Fexample.com%2FBOT${FAKE_TOKEN}`],
    ["text with no URL", "telegram polling loop failed"],
  ])("leaves %s untouched", (_label, input) => {
    expect(redactSecretsInText(input)).toBe(input);
  });

  const PAT = `ghp_${"a1B2".repeat(9)}`;

  it.each([
    [
      "a user and password",
      "fatal: unable to access 'https://x-access-token:s3cret@github.com/o/r.git/'",
      "fatal: unable to access 'https://REDACTED@github.com/o/r.git/'",
    ],
    ["an ssh URL", "ssh://git:PW@host:22/o/r.git", "ssh://REDACTED@host:22/o/r.git"],
    [
      "a token as the user, with no password",
      "https://glpat-abcdefghij0123456789@gitlab.com/o/r",
      "https://REDACTED@gitlab.com/o/r",
    ],
    [
      "a 40-hex token as the user",
      "https://0123456789abcdef0123456789abcdef01234567@github.com/o/r",
      "https://REDACTED@github.com/o/r",
    ],
    ["an empty user", "https://:SECRET@host/x", "https://REDACTED@host/x"],
    [
      "an @ inside the password, up to the last @ before the host",
      "connect through http://operator:p@ss@proxy.internal:3128/ failed",
      "connect through http://REDACTED@proxy.internal:3128/ failed",
    ],
    [
      "punctuation a URL must percent-encode inside the password",
      "connect through http://operator:it's<{|^}>`@proxy.internal:3128/ failed",
      "connect through http://REDACTED@proxy.internal:3128/ failed",
    ],
    [
      "a URL glued to a JSON-escaped newline",
      String.raw`{"msg":"push failed\nhttps://u:p@h/x"}`,
      String.raw`{"msg":"push failed\nhttps://REDACTED@h/x"}`,
    ],
    ["two URLs", "a://u:p@h1/ b://u:p@h2/", "a://REDACTED@h1/ b://REDACTED@h2/"],
  ])("masks URL credentials: %s", (_label, input, expected) => {
    expect(redactSecretsInText(input)).toBe(expected);
  });

  it.each(["ghp", "gho", "ghu", "ghs", "ghr"])("masks %s_ tokens", (prefix) => {
    const token = `${prefix}_${"A1b2".repeat(9)}`;
    expect(redactSecretsInText(`GH_TOKEN=${token} rest`)).toBe(`GH_TOKEN=${prefix}_REDACTED rest`);
  });

  it.each([
    ["after an identifier", `MY_TOKEN_${PAT}`, "MY_TOKEN_ghp_REDACTED"],
    ["after a digit", `1${PAT}`, "1ghp_REDACTED"],
    ["after a JSON-escaped newline", String.raw`"a\n${PAT}"`, String.raw`"a\nghp_REDACTED"`],
    ["after a colour code", `\u001b[31m${PAT}\u001b[0m`, "\u001b[31mghp_REDACTED\u001b[0m"],
    [
      "a fine-grained token",
      `x github_pat_${"A".repeat(22)}_${"b".repeat(59)} y`,
      "x github_pat_REDACTED y",
    ],
    [
      "an Anthropic OAuth token",
      `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${"Ab9_-".repeat(20)}`,
      "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-REDACTED",
    ],
    ["an Anthropic API key", `key sk-ant-api03-${"x".repeat(90)}.`, "key sk-ant-REDACTED."],
    [
      "a classic token cut short of its checksum",
      `candidate: ${PAT.slice(0, 4 + 30)}`,
      "candidate: ghp_REDACTED",
    ],
  ])("masks a token %s", (_label, input, expected) => {
    expect(redactSecretsInText(input)).toBe(expected);
  });

  /** An installation token in GitHub's app-id-and-JWT format. */
  const INSTALLATION_TOKEN = [
    "ghs_1234567_eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJpc3MiOiIxMjM0NTY3IiwiZXhwIjoxNzc3MjkxMjAwfQ",
    "Qx7-_bL9".repeat(43),
  ].join(".");

  it.each([
    ["alone", INSTALLATION_TOKEN, "ghs_REDACTED"],
    ["after =", `GITHUB_TOKEN=${INSTALLATION_TOKEN} rest`, "GITHUB_TOKEN=ghs_REDACTED rest"],
    [
      "in JSON-escaped text",
      String.raw`{"msg":"env\nGITHUB_TOKEN=${INSTALLATION_TOKEN}\n"}`,
      String.raw`{"msg":"env\nGITHUB_TOKEN=ghs_REDACTED\n"}`,
    ],
    [
      "after a colour code",
      `\u001b[33m${INSTALLATION_TOKEN}\u001b[0m`,
      "\u001b[33mghs_REDACTED\u001b[0m",
    ],
  ])("masks an app-id-and-JWT installation token %s", (_label, input, expected) => {
    expect(redactSecretsInText(input)).toBe(expected);
  });

  /** Shaped like an OpenAI key: base64url either side of the `T3BlbkFJ` marker. */
  const OPENAI_BODY = `${"aB3_-Zq9".repeat(9)}xyT3BlbkFJ${"Kp-7_wE2".repeat(9)}uv`;
  /** Shaped like an OpenRouter key: 64 lowercase hex characters. */
  const OPENROUTER_KEY = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;

  it.each(["proj", "svcacct", "admin"])("masks an OpenAI sk-%s- key", (kind) => {
    expect(redactSecretsInText(`OPENAI_API_KEY=sk-${kind}-${OPENAI_BODY} rest`)).toBe(
      `OPENAI_API_KEY=sk-${kind}-REDACTED rest`,
    );
  });

  it("masks an OpenAI key whole when its body holds a GitHub token prefix", () => {
    const key = `sk-proj-${"aB3_-Zq9".repeat(6)}ghp_${"A1b2C3d4".repeat(3)}T3BlbkFJ${"Kp-7_wE2".repeat(9)}uv`;

    expect(redactSecretsInText(`OPENAI_API_KEY=${key} rest`)).toBe(
      "OPENAI_API_KEY=sk-proj-REDACTED rest",
    );
  });

  it.each([
    [
      "an Anthropic key whose body holds an OpenAI key",
      `sk-ant-api03-aask-proj-${"b".repeat(20)}T3BlbkFJxyz`,
      "sk-ant-REDACTED",
    ],
    [
      "an OpenAI key whose body holds an Anthropic key",
      `sk-proj-${"aB3_-Zq9".repeat(3)}sk-ant-api03-${"c".repeat(20)}T3BlbkFJxyz`,
      "sk-proj-REDACTED",
    ],
    [
      "a URL whose password is an OpenAI key",
      `https://u:sk-proj-${OPENAI_BODY}@h/x`,
      "https://REDACTED@h/x",
    ],
    [
      "a GitHub token running into an OpenAI key it partly overlaps",
      `ghp_${"A".repeat(20)}sk-proj-${OPENAI_BODY}`,
      "ghp_REDACTED",
    ],
  ])("masks overlapping shapes as one: %s", (_label, input, expected) => {
    expect(redactSecretsInText(input)).toBe(expected);
  });

  it.each([
    ["alone", OPENROUTER_KEY, "sk-or-v1-REDACTED"],
    [
      "in a JSON-escaped error body",
      String.raw`{"msg":"llm failed","body":"Incorrect API key: ${OPENROUTER_KEY}\n"}`,
      String.raw`{"msg":"llm failed","body":"Incorrect API key: sk-or-v1-REDACTED\n"}`,
    ],
    [
      "as a bearer",
      `Authorization: Bearer ${OPENROUTER_KEY}`,
      "Authorization: Bearer sk-or-v1-REDACTED",
    ],
    ["cut short", `key ${OPENROUTER_KEY.slice(0, 9 + 24)}`, "key sk-or-v1-REDACTED"],
  ])("masks an OpenRouter key %s", (_label, input, expected) => {
    expect(redactSecretsInText(input)).toBe(expected);
  });

  it.each([
    ["an scp-style remote", "To git@github.com:o/r.git"],
    ["a URL with no userinfo", "remote: https://github.com/o/r/pull/new/cogmo/abc"],
    ["a port after the host", "https://github.com:443/o/r"],
    ["an address after a URL", "see https://github.com: denied for user@example.com"],
    ["a URL then an address in a JSON line", '{"url":"https://github.com","user":"a@b.c"}'],
    ["a push rejection", " ! [rejected]        cogmo/abc -> cogmo/abc (non-fast-forward)"],
    ["a short token-like word", "ghp_short and sk-ant-short"],
    ["a token-like word just under the length", `ghp_${"a1B2".repeat(4)}abc`],
    ["a word ending in a token prefix", "highs_and_lows_of_the_quarterly_report"],
    ["another such word", "laughs_per_minute_aggregate_counter_v2"],
    ["a hyphenated word ending in sk", "task-ant-colony-simulation-config-file"],
    ["a hyphenated word ending in sk-proj", "task-proj-management-overview-document-template"],
    ["an OpenAI-prefixed word without the marker", `sk-svcacct-${"a".repeat(80)}`],
    ["a hyphenated word ending in sk-or", "risk-or-v1-assessment-checklist-for-the-quarter"],
    ["OpenRouter's masked key label", "sk-or-v1-0e6...1c96"],
    ["an OpenRouter-prefixed word that is not hex", "sk-or-v1-configuration-overview-document"],
  ])("leaves %s untouched", (_label, input) => {
    expect(redactSecretsInText(input)).toBe(input);
  });

  it("is idempotent", () => {
    const once = redactSecretsInText(
      `https://u:${PAT}@github.com ${PAT} sk-ant-api03-${"y".repeat(30)} sk-proj-${OPENAI_BODY} ${OPENROUTER_KEY}`,
    );
    expect(redactSecretsInText(once)).toBe(once);
  });

  // A linear pass over 200k characters takes milliseconds, a quadratic one
  // tens of seconds, so a 5 s bound holds under any test load. A regex runs
  // synchronously, out of reach of the test timeout, so a larger input would
  // only make a regression block its worker for longer before failing. Keys
  // after the adversarial run show each shape still ran over all of it.
  it.each([
    ["a long word", "a".repeat(200_000)],
    ["repeated scheme separators", "://x".repeat(50_000)],
    ["repeated token prefixes", "ghp_".repeat(50_000)],
    ["repeated key prefixes", "sk-ant-".repeat(30_000)],
    ["repeated OpenAI key prefixes", "sk-proj-".repeat(25_000)],
    ["OpenAI key prefixes with no marker", `sk-admin-${"a".repeat(100)}`.repeat(1_800)],
    ["repeated OpenRouter key prefixes", "sk-or-v1-".repeat(22_000)],
    ["repeated valid tokens", `${PAT} ${OPENROUTER_KEY} `.repeat(1_800)],
  ])("stays linear on %s", (_label, run) => {
    const input = `${run} ${PAT} sk-proj-${OPENAI_BODY} ${OPENROUTER_KEY}`;
    const start = performance.now();
    const output = redactSecretsInText(input);
    truncationSafeLength(run);
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(output.endsWith(" ghp_REDACTED sk-proj-REDACTED sk-or-v1-REDACTED")).toBe(true);
  });
});

describe("literalSecretPattern", () => {
  const SECRET = "123456:AAsecret-tok_en";

  it.each([
    ["raw", SECRET],
    ["percent-encoded", encodeURIComponent(SECRET)],
    ["percent-encoded in lowercase hex", "123456%3aAAsecret-tok_en"],
    ["with an unreserved character percent-encoded", "123456:AAsecret%2Dtok%5Fen"],
  ])("masks the secret %s", (_, form) => {
    expect(redactLiterals(`token ${form}.`, [literalSecretPattern(SECRET)])).toBe(
      "token <redacted>.",
    );
  });

  it("masks every occurrence and leaves other text alone", () => {
    expect(redactLiterals(`${SECRET} and ${SECRET}`, [literalSecretPattern(SECRET)])).toBe(
      "<redacted> and <redacted>",
    );
    expect(redactLiterals("123456:AAsecret-other", [literalSecretPattern(SECRET)])).toBe(
      "123456:AAsecret-other",
    );
  });

  it("matches regex metacharacters literally", () => {
    const pattern = literalSecretPattern("a.b*c");

    expect(redactLiterals("axbbbc a.b*c", [pattern])).toBe("axbbbc <redacted>");
  });
});

describe("truncationSafeLength", () => {
  it.each([
    ["the empty text", "", 0],
    ["a last run with no secret start", 'tests ran\n{"report":[1,2,3]', 27],
    ["a start only in an earlier run", "https://u:p@h/ ok\ntrailing", 26],
    ["a start cut off before it is whole", "push to https:/", 15],
    ["a URL the cut ran through", "push to https://deploy:Sup", 13],
    ["a token the cut ran through", "env\nGH_TOKEN=ghp_a1B2", 13],
    ["the earliest of several starts", "env\nX=sk-ant-oat01-ab://u", 6],
    ["a last run after a tab", "a\tghs_123", 2],
    ["a whole text that is one run", "/bot123:abc", 0],
    ["an encoded token the cut ran through", "fetch https%3A%2F%2Fh%2Fbot12", 21],
    ["an OpenAI key the cut ran through", "env\nOPENAI_API_KEY=sk-proj-aB3_", 19],
    ["an OpenRouter key the cut ran through", "auth Bearer sk-or-v1-0e6", 12],
  ])("keeps all before a cut secret could begin: %s", (_label, text, expected) => {
    expect(truncationSafeLength(text)).toBe(expected);
  });
});

describe("truncationSafeStart", () => {
  it.each([
    ["the empty text", "", 0],
    ["a token the cut ran through", "a1B2c3 then more", 7],
    ["a password the cut ran through, its slash included", "/pass@host/o/r\nnext", 15],
    ["a secret a JSON string's quote ends", 'a1B2","ok":true', 5],
    ["a secret a JSON escape ends", "a1B2\\nnext", 5],
    ["text with no place a secret must end", "a1B2c3", 6],
  ])("keeps what follows the end of a cut secret: %s", (_label, text, expected) => {
    expect(truncationSafeStart(text)).toBe(expected);
  });
});
