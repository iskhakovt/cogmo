import * as R from "remeda";
import { fitTo } from "../../../util/string.js";

/** Telegram's cap on one message's text. */
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

/** Telegram's cap on a callback query answer's text, the toast a tap shows. */
const TELEGRAM_MAX_TOAST_LENGTH = 200;

/**
 * `lines` packed into as few messages as fit under the cap, split only
 * between lines, so a line (a skill with its pending deploy id) is never cut
 * in two. A single line over the cap is fitted on its own.
 */
export function packTelegramMessages(lines: readonly string[]): string[] {
  const packed = R.reduce(
    lines,
    (acc: { messages: string[]; current: string }, line) => {
      const joined = acc.current === "" ? line : `${acc.current}\n${line}`;
      if (joined.length <= TELEGRAM_MAX_MESSAGE_LENGTH) {
        return { messages: acc.messages, current: joined };
      }
      return {
        messages: acc.current === "" ? acc.messages : [...acc.messages, acc.current],
        current: fitTelegramMessage(line),
      };
    },
    { messages: [], current: "" },
  );
  return packed.current === "" ? packed.messages : [...packed.messages, packed.current];
}

/**
 * `lines` as {@link packTelegramMessages} packs them, but with a line over the
 * cap broken across messages, so that nothing is left out.
 */
export function splitTelegramMessages(lines: readonly string[]): string[] {
  return packTelegramMessages(
    lines.flatMap((line) =>
      line.length <= TELEGRAM_MAX_MESSAGE_LENGTH ? [line] : breakLine(line),
    ),
  );
}

/** `line` in pieces as long as the cap allows, none of which ends inside a character. */
function breakLine(line: string): string[] {
  const pieces: string[] = [];
  for (let start = 0; start < line.length; ) {
    const cap = start + TELEGRAM_MAX_MESSAGE_LENGTH;
    const splitsPair = cap < line.length && (line.codePointAt(cap - 1) ?? 0) > 0xffff;
    const end = splitsPair ? cap - 1 : cap;
    pieces.push(line.slice(start, end));
    start = end;
  }
  return pieces;
}

/**
 * `text` as Telegram accepts it in one message: unchanged when it fits, else
 * cut to the cap with an ellipsis. For a message whose facts also live in the
 * database (a deploy outcome), a shortened message beats a refused send.
 */
export function fitTelegramMessage(text: string): string {
  return fitTo(text, TELEGRAM_MAX_MESSAGE_LENGTH);
}

/**
 * `text` as Telegram accepts it in a callback query answer: unchanged when it
 * fits, else cut to the cap with an ellipsis. An answer over the cap fails,
 * and the tapper sees only the button's spinner.
 */
export function fitTelegramToast(text: string): string {
  return fitTo(text, TELEGRAM_MAX_TOAST_LENGTH);
}
