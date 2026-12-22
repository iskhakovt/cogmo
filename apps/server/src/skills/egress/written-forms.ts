/** One way a credential is written, which no other credential shares. */
export interface WrittenForm {
  text: string;
  /** The first character that holds any of the MAC. */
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

/** A text with its percent-encoded characters decoded. */
interface Decoded {
  text: string;
  /** Where in the source the character at `index` begins, or the source's end. */
  sourceAt(index: number): number;
}

/**
 * Where any of `forms` stands in `source`, in order and apart from each other.
 * Each character may be percent-encoded, however many times over: `%`, any
 * number of `25`, its two hex digits. Whatever wrote or read the text may have
 * cut it inside a form or an encoded character, so a part left at an edge is
 * found too: at the end once it reaches the MAC, since what comes before is no
 * secret and other text can end in it, and at the start from `MIN_CUT_CHARS` up.
 */
export function findWrittenForms(source: string, forms: ReadonlyArray<WrittenForm>): Span[] {
  const end = source.endsWith("…") ? source.length - 1 : source.length;
  const partial = /%(?:25)*([\da-f]?)$/i.exec(source.slice(0, end));
  const { text, sourceAt } = decode(source.slice(0, partial?.index ?? end));
  const mapped = ({ start, end }: Span): Span => ({ start: sourceAt(start), end: sourceAt(end) });
  return forms
    .flatMap((form) => [
      ...[...wholeForms(text, form), ...cutAtStart(text, form)].map(mapped),
      ...cutAtEnd(text, form, partial?.[1]?.toLowerCase()).map((start) => ({
        start: sourceAt(start),
        end,
      })),
    ])
    .sort((a, b) => a.start - b.start);
}

function decode(source: string): Decoded {
  if (!source.includes("%")) return { text: source, sourceAt: (index) => index };
  const starts = new Uint32Array(source.length + 1);
  const parts: string[] = [];
  let length = 0;
  let read = 0;
  const copyUntil = (end: number) => {
    parts.push(source.slice(read, end));
    for (; read < end; read += 1) starts[length++] = read;
  };
  for (const encoded of source.matchAll(/%(?:25)*([\da-f]{2})/gi)) {
    copyUntil(encoded.index);
    parts.push(String.fromCharCode(Number.parseInt(encoded[1] ?? "", 16)));
    starts[length++] = read;
    read += encoded[0].length;
  }
  copyUntil(source.length);
  starts[length] = source.length;
  return { text: parts.join(""), sourceAt: (index) => starts[index] ?? source.length };
}

function wholeForms(text: string, form: WrittenForm): Span[] {
  const spans: Span[] = [];
  let start = text.indexOf(form.text);
  while (start !== -1) {
    const end = paddingEnd(text, start + form.text.length, form);
    spans.push({ start, end });
    start = text.indexOf(form.text, end);
  }
  return spans;
}

function paddingEnd(text: string, from: number, { padding }: WrittenForm): number {
  let end = from;
  while (end < from + padding && text[end] === "=") end += 1;
  return end;
}

/** A form's last characters at the text's start, behind what is left of one cut inside it. */
function cutAtStart(text: string, form: WrittenForm): Span[] {
  const shortest = form.text.slice(-MIN_CUT_CHARS);
  // What is left has no `%`, so it decoded to itself.
  const lefts = [
    "",
    text.slice(0, 1),
    // `(?!25)` leaves one way to read a run of `25`s, so a long one costs no more than its length.
    /^(?:25)*(?!25)[\da-f]{2}/i.exec(text)?.[0] ?? "",
    /^5(?:25)*(?!25)[\da-f]{2}/i.exec(text)?.[0] ?? "",
  ];
  for (const left of lefts) {
    const at = text.slice(left.length, left.length + form.text.length).indexOf(shortest);
    const first = form.text.length - at - MIN_CUT_CHARS;
    // A whole form is `wholeForms`' to find.
    if (at === -1 || first < 1) continue;
    const cut = hexOf(form.text.charCodeAt(first - 1));
    if (
      text.startsWith(form.text.slice(first), left.length) &&
      cut.endsWith(left.slice(-2).toLowerCase())
    ) {
      return [{ start: 0, end: paddingEnd(text, left.length + at + MIN_CUT_CHARS, form) }];
    }
  }
  return [];
}

function hexOf(code: number): string {
  return code.toString(16).padStart(2, "0");
}

/**
 * Where a form's first characters begin that end the text. `digit` is the
 * hex digit, or none, that is left of an encoded character cut behind them.
 */
function cutAtEnd(text: string, form: WrittenForm, digit: string | undefined): number[] {
  const tail = text.slice(-form.text.length);
  const at = tail.lastIndexOf(form.text.slice(0, form.macAt));
  const length = tail.length - at;
  if (at === -1 || length >= form.text.length || !form.text.startsWith(tail.slice(at))) return [];
  const isNext = digit === hexOf(form.text.charCodeAt(length)).charAt(0);
  // No digit may begin any character, and a `2` one more `25`.
  const mayBeNext = isNext || digit === undefined || digit === "" || digit === "2";
  const reachesMac = length > form.macAt ? mayBeNext : isNext;
  return reachesMac ? [text.length - length] : [];
}
