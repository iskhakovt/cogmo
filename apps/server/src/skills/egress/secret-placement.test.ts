import { describe, expect, it } from "vitest";
import type { PlacedBinding } from "../secret-binding.js";
import {
  placeSecrets,
  secretPlaceholder,
  substitute,
  withoutPlaceholders,
} from "./secret-placement.js";

const KEY = new Uint8Array(32).fill(3);
const PH = secretPlaceholder(KEY, "run", "s");
const HEADER: PlacedBinding = {
  destination: "https://api.test/v1/*",
  location: "header",
  header: "Authorization: Bearer {{value}}",
};
const QUERY: PlacedBinding = { destination: "https://api.test", location: "query", query: "key" };
const PATH: PlacedBinding = {
  destination: "https://api.test/*",
  location: "path",
  path: "/bot{{value}}/*",
};

function place(
  binding: PlacedBinding,
  url: string,
  headers: ReadonlyArray<readonly [string, string]> = [],
  { method = "POST", body = "" } = {},
) {
  return placeSecrets({ method, url: new URL(url), headers, body: Buffer.from(body) }, [
    { name: "s", binding, placeholder: PH },
  ]);
}

/** What is sent for the request, with `value` in the place found. */
function sent(
  binding: PlacedBinding,
  url: string,
  value: string,
  headers: [string, string][] = [],
) {
  const { sites } = place(binding, url, headers);
  expect(sites).toHaveLength(1);
  return substitute(url, sites, new Map([["s", value]]));
}

describe("secretPlaceholder", () => {
  it("is one per run and name, and survives a URL's encoding", () => {
    expect(encodeURIComponent(PH)).toBe(PH);
    expect(secretPlaceholder(KEY, "run", "s")).toBe(PH);
    expect(
      new Set([PH, secretPlaceholder(KEY, "run2", "s"), secretPlaceholder(KEY, "run", "t")]).size,
    ).toBe(3);
  });
});

describe("placeSecrets", () => {
  const bearer: [string, string] = ["authorization", `Bearer ${PH}`];

  it("finds the placeholder in its place, and calls that no misuse", () => {
    expect(place(HEADER, "https://api.test/v1/a", [bearer])).toEqual({
      sites: [
        {
          name: "s",
          at: { kind: "header", header: "authorization", before: "Bearer ", after: "" },
        },
      ],
      misused: [],
    });
    expect(place(QUERY, `https://api.test/a?b=1&key=${PH}`).sites).toHaveLength(1);
    expect(place(PATH, `https://api.test/bot${PH}/send/x`).sites).toHaveLength(1);
  });

  it("finds nothing in a request without it", () => {
    expect(place(HEADER, "https://api.test/v1/a", [["Authorization", "Bearer own"]])).toEqual({
      sites: [],
      misused: [],
    });
  });

  it.each<[string, ReturnType<typeof place>]>([
    ["over plain http", place(HEADER, "http://api.test/v1/a", [bearer])],
    ["at another host", place(HEADER, "https://other.test/v1/a", [bearer])],
    ["at another port", place(HEADER, "https://api.test:8443/v1/a", [bearer])],
    ["at another path", place(HEADER, "https://api.test/v2/a", [bearer])],
    [
      "with a method that echoes",
      place(HEADER, "https://api.test/v1/a", [bearer], { method: "TRACE" }),
    ],
    ["in another header", place(HEADER, "https://api.test/v1/a", [["X-Other", `Bearer ${PH}`]])],
    [
      "in a header of another shape",
      place(HEADER, "https://api.test/v1/a", [["Authorization", PH]]),
    ],
    [
      "in a header sent twice",
      place(HEADER, "https://api.test/v1/a", [bearer, ["Authorization", "x"]]),
    ],
    ["as a header's name", place(HEADER, "https://api.test/v1/a", [[PH, "x"]])],
    ["in another parameter", place(QUERY, `https://api.test/?q=${PH}`)],
    ["in part of its parameter", place(QUERY, `https://api.test/?key=a${PH}`)],
    ["in a parameter sent twice", place(QUERY, `https://api.test/?key=${PH}&%6bey=1`)],
    ["in another segment", place(PATH, `https://api.test/x/bot${PH}`)],
    ["in a path the template does not match", place(PATH, `https://api.test/bot${PH}`)],
    ["in the body", place(HEADER, "https://api.test/v1/a", [], { body: `{"k":"${PH}"}` })],
  ])("calls it misuse %s", (_name, placement) => {
    expect(placement).toEqual({ sites: [], misused: ["s"] });
  });

  it("calls a second one beside its place misuse too", () => {
    const { sites, misused } = place(HEADER, `https://api.test/v1/a?q=${PH}`, [bearer]);

    expect(sites).toHaveLength(1);
    expect(misused).toEqual(["s"]);
  });

  it("calls one misuse behind text that starts like a placeholder", () => {
    expect(place(HEADER, `https://api.test/v1/cogmo-secret-${PH}`)).toEqual({
      sites: [],
      misused: ["s"],
    });
  });
});

describe("withoutPlaceholders", () => {
  it.each(["/bot{{value}}/a", "/cogmo-secret-{{value}}", "/{{value}}{{value}}", "/cogmo-secret-a"])(
    "gives back the text of %s",
    (text) => {
      expect(withoutPlaceholders(text.replaceAll("{{value}}", PH))).toBe(text);
    },
  );
});

describe("substitute", () => {
  it("writes a header whole", () => {
    const { headers } = sent(HEADER, "https://api.test/v1/a", "t%k n", [
      ["Authorization", `Bearer ${PH}`],
    ])._unsafeUnwrap();

    expect(headers).toEqual({ authorization: "Bearer t%k n" });
  });

  it("encodes a query's value, and leaves the other parameters as they are", () => {
    const { url } = sent(
      QUERY,
      `https://api.test/?a=%2f+b&key=${PH}&c`,
      "x&y=z #é",
    )._unsafeUnwrap();

    expect(url).toBe("https://api.test/?a=%2f+b&key=x%26y%3Dz%20%23%C3%A9&c");
  });

  it("takes a parameter's name as it is sent, a leading ? included", () => {
    expect(place(QUERY, `https://api.test/?a=1&?key=${PH}`).sites).toEqual([]);

    const { url } = sent(QUERY, `https://api.test/??a=1&key=${PH}`, "v")._unsafeUnwrap();
    expect(url).toBe("https://api.test/??a=1&key=v");
  });

  it("encodes a path's value as one segment, a bot token's colon as it is", () => {
    const at = `https://api.test/bot${PH}/send`;

    expect(sent(PATH, at, "12:Ab-c")._unsafeUnwrap().url).toBe("https://api.test/bot12:Ab-c/send");
    expect(sent(PATH, at, "../a?b")._unsafeUnwrap().url).toBe(
      "https://api.test/bot..%2Fa%3Fb/send",
    );
  });

  it.each<[string, ReturnType<typeof sent>]>([
    ["an empty value", sent(QUERY, `https://api.test/?key=${PH}`, "")],
    [
      "a line break in a header",
      sent(HEADER, "https://api.test/v1/a", "k\r\nX: y", [["Authorization", `Bearer ${PH}`]]),
    ],
    [
      "a header's value a server would trim",
      sent({ ...HEADER, header: "X-Key: {{value}}" }, "https://api.test/v1/a", "k ", [
        ["X-Key", PH],
      ]),
    ],
    [
      "a segment that climbs the path",
      sent({ ...PATH, path: "/{{value}}/*" }, `https://api.test/${PH}/a`, ".."),
    ],
    [
      "a segment that climbs it, spelt otherwise",
      sent({ ...PATH, path: "/%2e{{value}}/*" }, `https://api.test/%2e${PH}/a`, "."),
    ],
  ])("has no request to send for %s", (_name, result) => {
    expect(result._unsafeUnwrapErr()).toEqual({ unavailable: ["s"] });
  });

  it("names a secret that has no value", () => {
    const { sites } = place(QUERY, `https://api.test/?key=${PH}`);

    expect(substitute("https://api.test/", sites, new Map())._unsafeUnwrapErr()).toEqual({
      unavailable: ["s"],
    });
  });
});
