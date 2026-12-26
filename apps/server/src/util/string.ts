/**
 * Cap a string at `max` characters, replacing the last visible character with
 * an ellipsis when truncation occurs. Empty strings pass through verbatim
 * (rather than being rendered as `(empty)` — callers that want a placeholder
 * for empty input should handle that case themselves; this helper's contract
 * is "only modify the input when it exceeds `max`").
 *
 * Used by every operator-facing renderer (sessions list, profile rows,
 * `/mcp list`, error-message previews) so all surfaces ellipsize consistently.
 */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

/** A pattern for any of `names` as a whole: `turn` matches neither `turns` nor `turn.length`. */
function wholeName(names: ReadonlyArray<string>): string {
  return `(?:${names.join("|")})(?![\\w.@:-])`;
}

/**
 * Backslash-escapes every closing tag of the named elements that a lenient
 * reader would honor (any case, whitespace at the slash), so text placed
 * inside one of them can't end it. `names` are plain element names (letters,
 * digits, underscores), used in the pattern as they are.
 */
export function escapeClosingTags(text: string, names: ReadonlyArray<string>): string {
  const closing = new RegExp(`<(\\s*)\\/(\\s*${wholeName(names)})`, "gi");
  return text.replace(closing, "<$1\\/$2");
}

/**
 * `escapeClosingTags` for opening tags as well: `<name` becomes `\u003cname`,
 * so text placed inside a named element can't open one either. In JSON text both
 * are escapes of the same character, so parsing gives the original back. The
 * name directly follows the `<`, as XML and HTML require of a tag, and ends at a
 * space, slash, `>`, the text's end or a JSON escape (`\n`): `i < turn)` is code.
 */
export function escapeTags(text: string, names: ReadonlyArray<string>): string {
  const opening = new RegExp(`<((?:${names.join("|")})(?:[\\s/>\\\\]|$))`, "gi");
  return escapeClosingTags(text, names).replace(opening, "\\u003c$1");
}

/** `text` with the backslash `escapeClosingTags` puts before each named closing tag's slash removed. */
export function unescapeClosingTags(text: string, names: ReadonlyArray<string>): string {
  const escaped = new RegExp(`<(\\s*)\\\\\\/(\\s*${wholeName(names)})`, "gi");
  return text.replace(escaped, "<$1/$2");
}
