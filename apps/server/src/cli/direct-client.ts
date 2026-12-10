/**
 * `cogmo direct-client <command>` — register the clients that send turns and
 * read replies over the Direct channel's HTTP routes, and manage their bearer
 * tokens. See design/transport/direct-ingress.md → Clients.
 */

import { command, extendType, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import {
  type AddDirectClientError,
  addDirectClient,
  DIRECT_CLIENT_NAME_RE,
  type DirectClientDeps,
} from "../transport/direct/add-client.js";
import { revokeDirectClient } from "../transport/direct/revoke-client.js";
import { rotateDirectClientToken } from "../transport/direct/rotate-client-token.js";
import { identifier } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export type DirectClientCliDeps = DirectClientDeps;

const TOKEN_ONCE =
  "The token above is shown only once: give it to the client as COGMO_DIRECT_TOKEN.";

/** A name `direct-client add` can register. */
const clientName = extendType(identifier("name"), {
  async from(name) {
    if (!DIRECT_CLIENT_NAME_RE.test(name)) {
      throw new Error(describeAddError({ kind: "invalid_name" }, name));
    }
    return name;
  },
});

const existingName = positional({
  type: identifier("name"),
  displayName: "name",
  description: "An active client.",
});

export function directClientCli(io: CliIo, loadDeps: LoadDeps<DirectClientCliDeps>) {
  return subcommands({
    name: "direct-client",
    description: "Manage the clients of the Direct channel's HTTP routes.",
    cmds: {
      add: command({
        name: "add",
        description: "Register a client and print its token, once.",
        args: {
          name: positional({
            type: clientName,
            displayName: "name",
            description: "Lowercase letters, digits, - and _, letter-led, at most 32 chars.",
          }),
        },
        examples: [
          { description: "A terminal client", command: "cogmo direct-client add console" },
        ],
        handler: async (args) => add(args, await loadDeps(), io),
      }),
      rotate: command({
        name: "rotate",
        description: "Replace a client's token and print the new one, once.",
        args: { name: existingName },
        handler: async (args) => rotate(args, await loadDeps(), io),
      }),
      revoke: command({
        name: "revoke",
        description: "Revoke a client. Its token stops working at once.",
        args: { name: existingName },
        handler: async (args) => revoke(args, await loadDeps(), io),
      }),
      list: command({
        name: "list",
        description: "Show every client, active and revoked.",
        args: {},
        handler: async () => list(await loadDeps(), io),
      }),
    },
  });
}

async function add(args: { name: string }, deps: DirectClientCliDeps, io: CliIo): Promise<number> {
  const added = await addDirectClient(deps, args);
  if (added.isErr()) {
    io.err(describeAddError(added.error, args.name));
    return 1;
  }
  io.out(added.value.token);
  io.out(`Added Direct client "${args.name}". ${TOKEN_ONCE}`);
  return 0;
}

function describeAddError(e: AddDirectClientError, name: string): string {
  return match(e)
    .with(
      { kind: "invalid_name" },
      () =>
        `Invalid client name "${name}": it must be lowercase ASCII letters/digits/hyphen/underscore, start with a letter, ≤32 chars.`,
    )
    .with({ kind: "name_taken" }, () => `An active Direct client named "${name}" already exists.`)
    .exhaustive();
}

async function rotate(
  args: { name: string },
  deps: DirectClientCliDeps,
  io: CliIo,
): Promise<number> {
  const rotated = await rotateDirectClientToken(deps, args);
  if (rotated.isErr()) {
    io.err(describeNotFound(rotated.error, args.name));
    return 1;
  }
  io.out(rotated.value.token);
  io.out(`Rotated the token of Direct client "${args.name}". The old token stops working now.`);
  io.out(TOKEN_ONCE);
  return 0;
}

async function revoke(
  args: { name: string },
  deps: DirectClientCliDeps,
  io: CliIo,
): Promise<number> {
  const revoked = await revokeDirectClient(deps, { name: args.name, now: new Date() });
  if (revoked.isErr()) {
    io.err(describeNotFound(revoked.error, args.name));
    return 1;
  }
  io.out(`Revoked Direct client "${args.name}". Its token stops working now.`);
  return 0;
}

function describeNotFound(e: { kind: "not_found" }, name: string): string {
  return match(e)
    .with({ kind: "not_found" }, () => `No active Direct client named "${name}".`)
    .exhaustive();
}

async function list(deps: DirectClientCliDeps, io: CliIo): Promise<number> {
  const rows = await deps.runInTx((tx) => deps.transportStore.listDirectClients(tx));
  if (rows.length === 0) {
    io.out("No Direct clients.");
    return 0;
  }
  io.out("name\tstatus\tcreated");
  for (const row of rows) {
    io.out([row.name, row.status, row.createdAt.toISOString()].join("\t"));
  }
  return 0;
}
