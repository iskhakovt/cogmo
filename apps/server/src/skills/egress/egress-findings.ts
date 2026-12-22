import { isIP } from "node:net";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Node } from "web-tree-sitter";
import { isBlockedAddress } from "../../util/blocked-address.js";
import { type Destination, destinationAllowed, parseHttpUrl, portOf } from "../http-destination.js";
import {
  callArgument,
  fromImportStatementBindings,
  importStatementBindings,
  literalUrl,
  positionOf,
} from "../python-ast.js";
import { withPythonTree } from "../python-parser.js";
import type { SkillSource } from "../skill-source.js";
import { SkillNetworkSchema } from "../types.js";
import { type CallCondition, type ClientProblem, KNOWN_CLIENTS } from "./known-clients.js";
import { normalizeHost } from "./policy.js";

/** One thing in a skill the egress proxy would refuse or never carry; `line` is `skill.py`'s. */
export type EgressFinding =
  | { kind: "no_network_block" }
  | { kind: "private_allow_entry"; entry: string }
  | { kind: "private_address"; line: number; host: string }
  | { kind: "host_not_allowed"; line: number; destination: Destination }
  /** A host whose entry the manifest schema refuses. */
  | { kind: "host_not_listable"; line: number; host: string }
  | { kind: "client"; line: number; target: string; problem: ClientProblem; reason: string };

/** A finding with a place in `skill.py`. */
type CodeFinding = Extract<EgressFinding, { line: number }>;

/**
 * What in a skill would stop working with the egress proxy as its one way
 * out, as far as its manifest and body show, without running either
 * (design/skills.md → Egress proxy → Checking the live skills). Throws when
 * the grammar cannot load or returns no tree, as the classifier treats both.
 */
export async function readEgressFindings({
  manifest,
  body,
}: SkillSource): Promise<readonly EgressFinding[]> {
  const allow = manifest.network?.allow ?? [];
  const inCode = await withPythonTree(body, (root) => {
    if (root === null) throw new Error("tree-sitter returned no tree for the skill body");
    return [...urlFindings(root, allow), ...clientFindings(root)];
  });
  return [
    ...(manifest.network === undefined ? [{ kind: "no_network_block" } as const] : []),
    ...allow
      .filter((entry) => isPrivateHost(normalizeHost(entry.split(":")[0] ?? "")))
      .map((entry) => ({ kind: "private_allow_entry", entry }) as const),
    ...R.pipe(
      inCode,
      R.uniqueWith(R.isDeepEqual),
      R.sortBy((finding) => finding.line),
    ),
  ];
}

/** A finding as one line for the operator. */
export function describeEgressFinding(finding: EgressFinding): string {
  return match(finding)
    .with(
      { kind: "no_network_block" },
      () => "SKILL.md: no `network:` block, so every request would be refused",
    )
    .with(
      { kind: "private_allow_entry" },
      ({ entry }) =>
        `SKILL.md: network.allow lists '${entry}', a private address, refused even when listed`,
    )
    .with(
      { kind: "private_address" },
      ({ line, host }) =>
        `skill.py:${line}: '${host}' is a private address, refused even when listed`,
    )
    .with(
      { kind: "host_not_allowed" },
      ({ line, destination }) =>
        `skill.py:${line}: network.allow has no entry for '${entryFor(destination)}'`,
    )
    .with(
      { kind: "host_not_listable" },
      ({ line, host }) =>
        `skill.py:${line}: '${host}' is refused, and network.allow can hold no entry for it`,
    )
    .with({ kind: "client" }, ({ line, target, problem, reason }) => {
      const what = match(problem)
        .with("not_http1", () => "has no route through the proxy")
        .with("ignores_proxy", () => "does not use the proxy")
        .with("own_ca_list", () => "does not trust the proxy's certificates")
        .exhaustive();
      return `skill.py:${line}: ${target} ${what}: ${reason}`;
    })
    .exhaustive();
}

/** The `network.allow` entry that admits a destination through the proxy. */
function entryFor({ host, port }: Destination): string {
  return destinationAllowed({ host, port }, [host], "web") ? host : `${host}:${port}`;
}

/**
 * The text of a URL with an authority. `URL.parse` alone also reads a prose
 * string with a colon as one.
 */
const HAS_AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\//i;

/** A normalised host's characters; a template's braces are not among them. */
const PLAIN_HOST = /^[a-z0-9._:-]+$/;

/**
 * The host of a URL the source fixes, spelled as the proxy spells it; null
 * for a piece of one. Text that ends inside its authority is a piece when it
 * ends in a dot, is an operand of `+` or is part of a concatenated string,
 * none of which is evaluated.
 */
function wholeHost(node: Node, text: string): string | null {
  const hostname = URL.parse(text)?.hostname;
  if (hostname === undefined) return null;
  const open = URL.parse(`${text}x`)?.hostname !== hostname;
  if (open && (hostname.endsWith(".") || isJoined(node))) return null;
  const host = normalizeHost(hostname);
  return PLAIN_HOST.test(host) ? host : null;
}

function isJoined({ parent }: Node): boolean {
  return (
    parent?.type === "concatenated_string" ||
    (parent?.type === "binary_operator" && parent.childForFieldName("operator")?.text === "+")
  );
}

/** The literal URLs in `skill.py` whose host is private, or is one `allow` does not admit. */
function urlFindings(root: Node, allow: readonly string[]): CodeFinding[] {
  return root.descendantsOfType("string").flatMap((node): CodeFinding[] => {
    // A docstring, or any other string that is a statement, reaches no client.
    if (node.parent?.type === "expression_statement") return [];
    const text = literalUrl(node)?.head;
    if (text === undefined || !HAS_AUTHORITY.test(text)) return [];
    const host = wholeHost(node, text);
    if (host === null) return [];
    const { line } = positionOf(node);
    if (isPrivateHost(host)) return [{ kind: "private_address", line, host }];
    return parseHttpUrl(text).match(
      (url): CodeFinding[] => {
        const destination = { host, port: portOf(url) };
        if (destinationAllowed(destination, allow, "web")) return [];
        return SkillNetworkSchema.safeParse({ allow: [entryFor(destination)] }).success
          ? [{ kind: "host_not_allowed", line, destination }]
          : [{ kind: "host_not_listable", line, host }];
      },
      // Another scheme's client is what `clientFindings` reports.
      () => [],
    );
  });
}

/**
 * Whether a host is an address off the public internet, or `localhost`, which
 * is loopback by definition (RFC 6761 §6.3). Any other name is not resolved.
 */
function isPrivateHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const family = isIP(host);
  return family !== 0 && isBlockedAddress(host, family);
}

/** The imports and calls in `skill.py` that `KNOWN_CLIENTS` lists. */
function clientFindings(root: Node): CodeFinding[] {
  const imports = root
    .descendantsOfType(["import_statement", "import_from_statement"])
    .map((node) => ({ line: positionOf(node).line, ...readImport(node) }));
  const bound = new Map(imports.flatMap((i) => i.bindings.map((b) => [b.name, b.target] as const)));
  const calls = root.descendantsOfType("call").flatMap((call) => {
    const target = calledTarget(call, bound);
    return target === null ? [] : [{ call, line: positionOf(call).line, target }];
  });
  return KNOWN_CLIENTS.flatMap((client) => {
    const lines = match(client)
      .with({ on: "import" }, ({ target }) =>
        imports
          .filter(({ names }) => names.some((n) => n === target || n.startsWith(`${target}.`)))
          .map(({ line }) => line),
      )
      .with({ on: "call" }, ({ target, when }) =>
        calls.filter((c) => c.target === target && holds(when, c.call)).map(({ line }) => line),
      )
      .exhaustive();
    const { target, problem, reason } = client;
    return lines.map((line): CodeFinding => ({ kind: "client", line, target, problem, reason }));
  });
}

/** An import statement's dotted names, as `import a.b` or `from a import b` load them, and its bindings. */
function readImport(statement: Node) {
  if (statement.type === "import_statement") {
    const names = statement
      .childrenForFieldName("name")
      .map((name) => (name.childForFieldName("name") ?? name).text);
    return { names, bindings: importStatementBindings(statement) };
  }
  const bindings = fromImportStatementBindings(statement);
  const module = statement.childForFieldName("module_name");
  const names = module?.type === "dotted_name" ? [module.text] : [];
  return { names: [...names, ...bindings.map((b) => b.target)], bindings };
}

/** The dotted name a call reaches through the file's imports; null for any other callee. */
function calledTarget(call: Node, bound: ReadonlyMap<string, string>): string | null {
  const [head = "", ...rest] = call.childForFieldName("function")?.text.split(".") ?? [];
  const module = bound.get(head);
  return module === undefined ? null : [module, ...rest].join(".");
}

function holds(condition: CallCondition, call: Node): boolean {
  // These are keyword-only parameters, so no position names them.
  const given = (name: string) => callArgument(call, Number.POSITIVE_INFINITY, name);
  return match(condition)
    .with({ kind: "always" }, () => true)
    .with(
      { kind: "keyword_given" },
      ({ name }) => (given(name) ?? { type: "none" }).type !== "none",
    )
    .with({ kind: "keyword_false" }, ({ name }) => given(name)?.type === "false")
    .with({ kind: "keyword_not_true" }, ({ name }) => given(name)?.type !== "true")
    .exhaustive();
}
