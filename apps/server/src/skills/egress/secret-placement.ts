import { createHmac } from "node:crypto";
import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import { z } from "zod";
import { CTX_CONTRACT } from "../ctx-contract.js";
import { portOf } from "../http-destination.js";
import {
  type BoundSecret,
  type PlacedBinding,
  parseHeaderTemplate,
  VALUE_SLOT,
} from "../secret-binding.js";

/**
 * Where a request holds a bound secret's placeholder, and the request with the
 * value in its place (design/skills-egress.md → Egress proxy → Substitution). Pure:
 * the values come from `cogmo serve`, once the policy forwards the request.
 */

/**
 * What a run's skill gets for a bound secret. Any process that has the key can
 * tell it again. Its characters mean the same in a URL, a header and JSON, so
 * no client rewrites it.
 */
export function secretPlaceholder(key: Uint8Array, runId: string, name: string): string {
  // JSON, which no egress credential's claim is, keeps the two uses of the key apart.
  const claim = JSON.stringify(["skill-secret", runId, name]);
  return `cogmo-secret-${createHmac("sha256", key).update(claim).digest("base64url")}`;
}

/** A placeholder of any run, though text before it starts like one: no other starts inside it. */
const PLACEHOLDERS = /cogmo-secret-(?:(?!cogmo-secret-)[\w-]){43}/g;

/** What became of the bound secrets a request named, as `skill_egress.bindings` holds it. */
export const EgressBindingsSchema = z.array(
  z.object({
    name: z.string().min(1),
    /**
     * `substituted`: the value written in; the row's outcome says whether it
     * was sent. `misuse`: the placeholder stood where its binding does not put
     * it, and went no further than as itself. `unavailable`: no value to put
     * there, so the request was refused. `withheld`: in its place, on a request
     * not sent for another reason.
     */
    use: z.enum(["substituted", "misuse", "unavailable", "withheld"]),
  }),
);
export type EgressBindings = z.infer<typeof EgressBindingsSchema>;

export function usesOf(
  use: EgressBindings[number]["use"],
  names: ReadonlyArray<string>,
): EgressBindings {
  return names.map((name) => ({ name, use }));
}

/** A bound secret with the run's placeholder for it. */
export interface HeldSecret extends BoundSecret {
  placeholder: string;
}

/** One place a value goes. */
export interface SecretSite {
  name: string;
  at:
    | { kind: "header"; header: string; before: string; after: string }
    | { kind: "query"; index: number }
    | { kind: "path"; index: number; before: string; after: string };
}

export interface PlacementRequest {
  method: string;
  /** The URL the policy checked. */
  url: URL;
  headers: ReadonlyArray<readonly [name: string, value: string]>;
  body: Uint8Array;
}

export interface Placement {
  sites: SecretSite[];
  /** The secrets whose placeholder is anywhere but in its site. */
  misused: string[];
}

/** The methods a value is sent with: `ctx.http`'s. A `TRACE` would echo it. */
const METHODS: ReadonlyArray<string> = CTX_CONTRACT["http.request"].args.shape.method.options;

export function placeSecrets(
  request: PlacementRequest,
  secrets: ReadonlyArray<HeldSecret>,
): Placement {
  if (secrets.length === 0) return { sites: [], misused: [] };
  // Read once, whatever number of secrets the skill binds.
  const { url, headers, body } = request;
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const text = [url.href, ...headers.flat(), bytes.toString("latin1")];
  const found = R.countBy(
    text.flatMap((part) => part.match(PLACEHOLDERS) ?? []),
    R.identity(),
  );
  const placed = secrets.map((secret) => {
    const site = siteOf(request, secret);
    const count = found[secret.placeholder] ?? 0;
    return { name: secret.name, site, stray: count - (site === null ? 0 : 1) };
  });
  return {
    sites: placed.map(({ site }) => site).filter((site) => site !== null),
    misused: placed.filter(({ stray }) => stray > 0).map(({ name }) => name),
  };
}

function siteOf(request: PlacementRequest, secret: HeldSecret): SecretSite | null {
  const { method, url, headers } = request;
  const { name, binding, placeholder } = secret;
  if (!METHODS.includes(method) || !isDestination(url, binding.destination)) return null;
  const at = match(binding)
    .returnType<SecretSite["at"] | null>()
    .with({ location: "header" }, ({ header }) => {
      const wanted = parseHeaderTemplate(header);
      const sent = headers.filter(([sentName]) => sentName.toLowerCase() === wanted.name);
      const [before, after] = aroundSlot(wanted.value);
      return sent.length === 1 && sent[0]?.[1].trim() === `${before}${placeholder}${after}`
        ? { kind: "header", header: wanted.name, before, after }
        : null;
    })
    .with({ location: "query" }, ({ query }) => {
      const parameters = parametersOf(url);
      const index = parameters.findIndex((p) => parameterName(p) === query);
      const once = parameters.filter((p) => parameterName(p) === query).length === 1;
      return once && parameters[index]?.slice(parameters[index].indexOf("=") + 1) === placeholder
        ? { kind: "query", index }
        : null;
    })
    .with({ location: "path" }, ({ path }) => {
      const template = segmentsOf(path);
      const index = template.findIndex((segment) => segment.includes(VALUE_SLOT));
      const [before, after] = aroundSlot(template[index] ?? "");
      const wanted = template.with(index, `${before}${placeholder}${after}`);
      return matchesPath(wanted, segmentsOf(url.pathname))
        ? { kind: "path", index, before, after }
        : null;
    })
    .exhaustive();
  return at === null ? null : { name, at };
}

/** `text` as the audit keeps it: any run's placeholder as its template's text. */
export function withoutPlaceholders(text: string): string {
  return text.replaceAll(PLACEHOLDERS, VALUE_SLOT);
}

/**
 * The URL and headers to send with the values in their sites, or the secrets
 * whose value is missing or cannot stand in its place.
 */
export function substitute(
  url: string,
  sites: ReadonlyArray<SecretSite>,
  values: ReadonlyMap<string, string>,
): Result<{ url: string; headers: Record<string, string> }, { unavailable: string[] }> {
  const written = sites.map(({ name, at }) => {
    const value = values.get(name);
    return { name, at, text: value === undefined || value === "" ? null : textAt(at, value) };
  });
  const unavailable = written.filter(({ text }) => text === null).map(({ name }) => name);
  if (unavailable.length > 0) return err({ unavailable });
  const target = new URL(url);
  const headers: Record<string, string> = {};
  for (const { at, text } of written) {
    if (text === null) continue;
    match(at)
      .with({ kind: "header" }, ({ header }) => {
        headers[header] = text;
      })
      .with({ kind: "query" }, ({ index }) => {
        const parameters = parametersOf(target);
        const parameter = parameters[index] ?? "";
        const name = parameter.slice(0, parameter.indexOf("="));
        target.search = `?${parameters.with(index, `${name}=${text}`).join("&")}`;
      })
      .with({ kind: "path" }, ({ index }) => {
        target.pathname = `/${segmentsOf(target.pathname).with(index, text).join("/")}`;
      })
      .exhaustive();
  }
  return ok({ url: target.href, headers });
}

/** `value` as it is written at `at`, its template's text around it; null when it cannot be. */
function textAt(at: SecretSite["at"], value: string): string | null {
  return match(at)
    .with({ kind: "header" }, ({ before, after }) => {
      const header = `${before}${value}${after}`;
      // Printable ASCII: a line break would end the header. A server drops spaces at its ends.
      return /^[ -~]+$/.test(value) && header === header.trim() ? header : null;
    })
    .with({ kind: "query" }, () => encoded(value))
    .with({ kind: "path" }, ({ before, after }) => {
      const text = encoded(value);
      const segment = text === null ? null : `${before}${text}${after}`;
      // A URL parser takes these for steps along the path, `%2e` for a dot.
      return segment !== null && /^(?:\.|%2e){1,2}$/i.test(segment) ? null : segment;
    })
    .exhaustive();
}

/** Percent-encoded but for `:` and `@`, which a segment and a query both take, as a bot token has one. */
function encoded(value: string): string | null {
  if (!value.isWellFormed()) return null;
  return encodeURIComponent(value).replaceAll("%3A", ":").replaceAll("%40", "@");
}

/** Whether `url` is where the binding's destination pattern points, scheme and port included. */
function isDestination(url: URL, destination: PlacedBinding["destination"]): boolean {
  const [, authority = "", path] = /^https:\/\/([^/]+)(\/.*)?$/.exec(destination) ?? [];
  const [host = "", port = "443"] = authority.toLowerCase().split(":");
  return (
    url.protocol === "https:" &&
    url.hostname === host &&
    portOf(url) === Number(port) &&
    (path === undefined || matchesPath(segmentsOf(path), segmentsOf(url.pathname)))
  );
}

/** `*` is any one segment and, as the last, one or more. */
function matchesPath(pattern: ReadonlyArray<string>, sent: ReadonlyArray<string>): boolean {
  const open = pattern.at(-1) === "*";
  if (open ? sent.length < pattern.length : sent.length !== pattern.length) return false;
  return pattern.every((segment, i) => segment === "*" || segment === sent[i]);
}

function segmentsOf(path: string): string[] {
  return path.split("/").slice(1);
}

function parametersOf(url: URL): string[] {
  return url.search.slice(1).split("&");
}

/** As a server reads it, so that no other spelling of the name hides a second one. */
function parameterName(parameter: string): string {
  // Behind a `&`, since a leading `?` would be dropped.
  const [name] = new URLSearchParams(`&${parameter}`).keys();
  return name ?? "";
}

function aroundSlot(template: string): [before: string, after: string] {
  const [before = "", after = ""] = template.split(VALUE_SLOT);
  return [before, after];
}
