import { describe, expect, it } from "vitest";
import { findWrittenForms } from "./written-forms.js";

/** Its MAC begins at the `M`. */
const FORM = { text: "claim.MACMACMACMACMACMAC", macAt: 6, padding: 2 };

/** What `findWrittenForms` finds in `source`, as text. */
const found = (source: string) =>
  findWrittenForms(source, [FORM]).map(({ start, end }) => source.slice(start, end));

describe("findWrittenForms", () => {
  it.each([
    ["as they are", `a ${FORM.text}, ${FORM.text}`, [FORM.text, FORM.text]],
    ["with their padding and no more", `${FORM.text}===`, [`${FORM.text}==`]],
    [
      "partly percent-encoded",
      `%41 %63laim%2e%25254DACMACMACMACMACMAC%3d`,
      ["%63laim%2e%25254DACMACMACMACMACMAC%3d"],
    ],
    ["cut at both edges", "CMACMACMACMACMAC, claim.M", ["CMACMACMACMACMAC", "claim.M"]],
    ["cut before an ellipsis", "a claim.MAC…", ["claim.MAC"]],
    ["cut after one hex digit", "a claim.%4", ["claim.%4"]],
    ["cut before a digit that could begin another `25`", "a claim.M%252", ["claim.M%252"]],
    ["behind the end of the one cut", "52541CMACMACMACMACMAC", ["52541CMACMACMACMACMAC"]],
    ["behind a cut escape that their start completes", "%2claim.MACMACMACMACMACMAC", [FORM.text]],
    ["cut behind such an escape", "%25aclaim.MA…", ["claim.MA"]],
    ["behind a whole escape", "%25claim.MACMACMACMACMACMAC", [FORM.text]],
    ["behind its last digit", "1CMACMACMACMACMAC", ["1CMACMACMACMACMAC"]],
  ])("finds forms %s", (_name, source, expected) => {
    expect(found(source)).toEqual(expected);
  });

  it.each([
    ["a start that ends before the MAC", "a claim."],
    ["one cut in a character before the MAC", "a claim%2"],
    ["one whose cut character is another", "a claim.M%5"],
    ["one inside a text", "a claim.MAC, b"],
    ["a short end", "MACMACMACMACMAC"],
    ["an end behind encoded digits", "%34%31CMACMACMACMACMAC"],
    ["an end behind one encoded digit", "%31CMACMACMACMACMAC"],
    ["an end inside a text", "a CMACMACMACMACMAC"],
  ])("leaves %s", (_name, source) => {
    expect(found(source)).toEqual([]);
  });
});
