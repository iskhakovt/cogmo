/** One way a credential is written, which no other credential shares. */
export interface WrittenForm {
  text: string;
  /** The first character that depends on the MAC. */
  macAt: number;
  /** How many `=` may follow it. */
  padding: number;
}

/** A part of a text, `end` not included. */
export interface Span {
  start: number;
  end: number;
}

/** The shortest end of a form, its padding not counted, that is found at a text's start. */
const MIN_CUT_CHARS = 16;

/**
 * Where any of `forms` stands in `source`, in order and apart from each other.
 * Each character may be percent-encoded, however many times over: `%`, any
 * number of `25`, its two hex digits. Whatever wrote or read the text may have
 * cut it inside a form or an encoded character, so a part left at an edge is
 * found too: at the end once it reaches the first character that depends on the
 * MAC, or the first hex digit of that one, since what comes before is no secret
 * and other text can end in it, and at the start from `MIN_CUT_CHARS` up.
 */
export function findWrittenForms(source: string, forms: ReadonlyArray<WrittenForm>): Span[] {
  const end = source.endsWith("…") ? source.length - 1 : source.length;
  const lefts = leftsOfCut(source);
  return forms
    .flatMap((form) => [...cutAtStart(source, lefts, form), ...fromTheirStart(source, end, form)])
    .sort((a, b) => a.start - b.start);
}

/**
 * The whole forms, and the one cut where the text ends at `end`. It looks from
 * each place one may begin, and never decodes ahead of it: in `%2` and then a
 * form, the form's first character reads as the escape's second digit.
 */
function fromTheirStart(source: string, end: number, form: WrittenForm): Span[] {
  const spans: Span[] = [];
  const [first] = form.text;
  for (let start = 0; start < end; start += 1) {
    if (source[start] !== first && source[start] !== "%") continue;
    const read = readForm(source, start, form.text, 0);
    if (read.index === form.text.length) {
      const span = { start, end: paddingEnd(source, read.end, form) };
      spans.push(span);
      start = span.end - 1;
    } else if (read.index >= form.macAt && endsInside(source.slice(read.end, end), read, form)) {
      spans.push({ start, end });
      break;
    }
  }
  return spans;
}

/** How far a text spells a form: up to its character `index`, which would begin at `end`. */
interface FormRead {
  index: number;
  end: number;
}

function readForm(source: string, start: number, form: string, from: number): FormRead {
  let index = from;
  let end = start;
  while (index < form.length) {
    const character = characterAt(source, end);
    if (character.text !== form[index]) break;
    index += 1;
    end = character.end;
  }
  return { index, end };
}

const ESCAPE = /%(?:25)*([\da-f]{2})/iy;

/** The character that begins at `at`, decoded, and where it ends. */
function characterAt(source: string, at: number): { text: string; end: number } {
  if (source[at] === "%") {
    ESCAPE.lastIndex = at;
    const [, digits] = ESCAPE.exec(source) ?? [];
    if (digits !== undefined) {
      return { text: String.fromCharCode(Number.parseInt(digits, 16)), end: ESCAPE.lastIndex };
    }
  }
  return { text: source.charAt(at), end: at + 1 };
}

/** Whether a text that ends in `rest`, after what `read` read, was cut inside the form. */
function endsInside(rest: string, { index }: FormRead, form: WrittenForm): boolean {
  if (rest === "") return index > form.macAt;
  const partial = /^%(?:25)*([\da-f]?)$/i.exec(rest);
  if (partial === null) return false;
  const digit = partial[1]?.toLowerCase() ?? "";
  if (digit === hexOf(form.text.charCodeAt(index)).charAt(0)) return true;
  // No digit may begin any character, and a `2` one more `25`.
  return index > form.macAt && (digit === "" || digit === "2");
}

/** The padding may be percent-encoded too. */
function paddingEnd(source: string, from: number, { padding }: WrittenForm): number {
  return readForm(source, from, "=".repeat(padding), 0).end;
}

/**
 * What a cut inside an encoded character can leave of it at the text's start:
 * nothing, its last digit, or some of its `25`s and both digits.
 */
function leftsOfCut(source: string): string[] {
  return [
    "",
    source.slice(0, 1),
    // `(?!25)` leaves one way to read a run of `25`s, so a long one costs no more than its length.
    /^(?:25)*(?!25)[\da-f]{2}/i.exec(source)?.[0] ?? "",
    /^5(?:25)*(?!25)[\da-f]{2}/i.exec(source)?.[0] ?? "",
  ];
}

/** A form's last characters at the text's start, behind what is left of the one cut inside. */
function cutAtStart(source: string, lefts: ReadonlyArray<string>, form: WrittenForm): Span[] {
  const last = form.text.length - MIN_CUT_CHARS;
  for (const left of lefts) {
    const digits = left.slice(-2).toLowerCase();
    const next = characterAt(source, left.length).text;
    if (next === "") continue;
    // From the second character on: a whole form is `fromTheirStart`'s to find.
    for (
      let i = form.text.indexOf(next, 1);
      i !== -1 && i <= last;
      i = form.text.indexOf(next, i + 1)
    ) {
      if (!hexOf(form.text.charCodeAt(i - 1)).endsWith(digits)) continue;
      const read = readForm(source, left.length, form.text, i);
      if (read.index === form.text.length) {
        return [{ start: 0, end: paddingEnd(source, read.end, form) }];
      }
    }
  }
  return [];
}

function hexOf(code: number): string {
  return code.toString(16).padStart(2, "0");
}
