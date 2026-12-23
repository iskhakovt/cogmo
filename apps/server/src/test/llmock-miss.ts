/**
 * How llmock cassette fixtures match: `prepareCassetteFixture` adjusts each
 * fixture `loadCassette` loads, and `describeMiss` explains a request none
 * matched, with the request's match key and the closest fixtures, each with
 * the fields where it differs. `describeMiss` takes the request after
 * `requestTransform`, which is what fixture keys are compared against. Under
 * `src/` so it is tsc-checked; used by `test/llmock-setup.ts`.
 */
import { type ChatCompletionRequest, type Fixture, getTextContent } from "@copilotkit/aimock";
import { normalizeCodingTask } from "./llmock-coding-task.js";
import { normalizeHappenedIn } from "./llmock-happened-in.js";

export interface CassetteFixture {
  readonly fixture: Fixture;
  /** File the fixture was loaded from, relative to the cassette directory. */
  readonly file: string;
}

const EXCERPT = 60;
const CANDIDATES = 3;

function lastUserText(req: ChatCompletionRequest): string | undefined {
  const last = req.messages.findLast(
    (m) => m.role === "user" && getTextContent(m.content) !== null,
  );
  return last === undefined ? undefined : (getTextContent(last.content) ?? undefined);
}

function currentTurnHasToolResult(req: ChatCompletionRequest): boolean {
  const lastUser = req.messages.findLastIndex((m) => m.role === "user");
  return req.messages.slice(lastUser + 1).some((m) => m.role === "tool");
}

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** A window of `text` around `at`, JSON-quoted, with ellipses where it is cut. */
function quote(text: string, at: number): string {
  const start = Math.max(0, at - EXCERPT / 2);
  const slice = JSON.stringify(text.slice(start, start + EXCERPT));
  return `${start > 0 ? "…" : ""}${slice}${start + EXCERPT < text.length ? "…" : ""}`;
}

/** The text a fixture of this request's kind is keyed on. */
function keyText(req: ChatCompletionRequest): string | undefined {
  return req.embeddingInput ?? lastUserText(req);
}

function fixtureText(fixture: Fixture): string | undefined {
  const { userMessage, inputText } = fixture.match;
  const text = inputText ?? userMessage;
  return typeof text === "string" ? text : undefined;
}

/**
 * Whether a fixture recorded on `fixtureModel` answers `requestModel`: the
 * same id, or that id's dated snapshot (`claude-haiku-4-5-20251001`).
 */
function modelMatches(fixtureModel: string, requestModel: string): boolean {
  if (fixtureModel === requestModel) return true;
  return (
    requestModel.startsWith(fixtureModel) &&
    /^-\d{8}$/.test(requestModel.slice(fixtureModel.length))
  );
}

/**
 * Hold a loaded fixture's `model` to {@link modelMatches}. aimock alone
 * accepts the recorded id followed by any `-<digit>…`, so a `claude-sonnet-5`
 * cassette would answer `claude-sonnet-5-5` with another model's recording.
 * Mutates the fixture aimock holds, which is what its router reads.
 */
function narrowModelMatch(fixture: Fixture): void {
  const recorded = fixture.match.model;
  if (typeof recorded !== "string") return;
  fixture.match.predicate = (req) => req.model === undefined || modelMatches(recorded, req.model);
}

/**
 * Adjust a fixture `loadCassette` loaded: {@link narrowModelMatch}, then
 * {@link normalizeEmbeddingMatch}, which keeps the predicate the first sets.
 * A recorded prompt takes the coding-task masks a request takes, so a cassette
 * may hold the raw text of one.
 */
export function prepareCassetteFixture(fixture: Fixture): void {
  narrowModelMatch(fixture);
  normalizeEmbeddingMatch(fixture);
  const { userMessage } = fixture.match;
  if (typeof userMessage === "string") {
    fixture.match.userMessage = normalizeCodingTask(userMessage);
  }
}

/**
 * Match a loaded embedding fixture's recorded wire input with the month
 * normalized. aimock compares `embeddingRequest` verbatim with the original
 * request, not the one `requestTransform` returns, so a fact Hindsight stamped
 * "(happened in November 2026)" would miss the next month. The predicate
 * makes the same comparison over the inputs as aimock joins them, month
 * normalized on both sides, and keeps any predicate already set. It sees only
 * that joined text: a recording with `dimensions` or token inputs keeps the
 * exact match, and a request matches a recording it differs from only in its
 * array split, its `dimensions`, token inputs, or its endpoint (Ollama's
 * `/api/embed`). Mutates the fixture aimock holds, which is what its router
 * reads.
 */
function normalizeEmbeddingMatch(fixture: Fixture): void {
  const recorded = fixture.match.embeddingRequest;
  if (recorded === undefined || recorded.dimensions !== undefined) return;
  const inputs = typeof recorded.input === "string" ? [recorded.input] : recorded.input;
  if (!Array.isArray(inputs) || !inputs.every((input) => typeof input === "string")) return;
  const wire = normalizeHappenedIn(inputs.join(" "));
  const prior = fixture.match.predicate;
  delete fixture.match.embeddingRequest;
  fixture.match.predicate = (req) =>
    (prior === undefined || prior(req)) && normalizeHappenedIn(req.embeddingInput) === wire;
}

function differences(req: ChatCompletionRequest, fixture: Fixture, text: string): string[] {
  const { match } = fixture;
  const diffs: string[] = [];
  const own = fixtureText(fixture);
  if (own !== undefined && own !== text) {
    const at = commonPrefix(own, text);
    diffs.push(`text differs at char ${at}: fixture ${quote(own, at)}, request ${quote(text, at)}`);
  }
  if (typeof match.model === "string" && !modelMatches(match.model, req.model)) {
    diffs.push(`model ${match.model}`);
  }
  if (match.hasToolResult !== undefined && match.hasToolResult !== currentTurnHasToolResult(req)) {
    diffs.push(`hasToolResult ${match.hasToolResult}`);
  }
  if (
    match.toolName !== undefined &&
    !(req.tools ?? []).some((t) => t.function.name === match.toolName)
  ) {
    diffs.push(`toolName ${match.toolName}`);
  }
  if (match.endpoint !== undefined && match.endpoint !== req._endpointType) {
    diffs.push(`endpoint ${match.endpoint}`);
  }
  return diffs;
}

/** One-paragraph account of a miss, for the 503 body and the failing test's report. */
export function describeMiss(
  req: ChatCompletionRequest,
  cassette: ReadonlyArray<CassetteFixture>,
): string {
  const text = keyText(req) ?? "";
  const tools = (req.tools ?? []).map((t) => t.function.name);
  const key = [
    `endpoint=${req._endpointType ?? "chat"}`,
    `model=${req.model}`,
    `turn=${req.messages.filter((m) => m.role === "assistant").length}`,
    `hasToolResult=${currentTurnHasToolResult(req)}`,
    ...(tools.length > 0
      ? [`tools=${tools.slice(0, 5).join(",")}${tools.length > 5 ? ",…" : ""}`]
      : []),
    // A turn's user message opens with its turn context; the words that
    // tell requests apart are at the end.
    `text=(${text.length} chars) ${quote(text, text.length - EXCERPT / 2)}`,
  ].join(" ");

  const ranked = cassette
    .map((c) => {
      const own = fixtureText(c.fixture);
      const modelOk =
        typeof c.fixture.match.model !== "string" || modelMatches(c.fixture.match.model, req.model);
      return { c, prefix: own === undefined ? -1 : commonPrefix(own, text), modelOk };
    })
    .filter((r) => r.prefix >= 0)
    .toSorted((a, b) => b.prefix - a.prefix || Number(b.modelOk) - Number(a.modelOk))
    .slice(0, CANDIDATES);

  const closest =
    cassette.length === 0
      ? "  the cassette is empty"
      : ranked.length === 0
        ? "  no fixture in the cassette is keyed on text"
        : ranked
            .map(
              ({ c }) =>
                `  ${c.file}: ${differences(req, c.fixture, text).join("; ") || "no difference found"}`,
            )
            .join("\n");
  return `no fixture matched ${key}\nclosest of ${cassette.length} in the cassette:\n${closest}`;
}
