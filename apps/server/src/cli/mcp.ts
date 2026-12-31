/** `cogmo mcp <command>` — what chat commands can't change about a tool server: its private mark, whether a program may run, and a tool's change too large for a chat. */

import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import type { AgentStore, Profile } from "../agent/store/index.js";
import { secretNamesOf } from "../mcp/config.js";
import { type MarkServerPrivateDeps, markServerPrivate } from "../mcp/mark-server-private.js";
import {
  type ReviewToolChangeDeps,
  reviewToolChange,
  reviewToolChangeCommand,
} from "../mcp/review-tool-change.js";
import { type TrustServerDeps, trustServer } from "../mcp/trust-server.js";
import { identifier, optionalOption, text } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface McpCliDeps extends MarkServerPrivateDeps {
  agentStore: Pick<AgentStore, "getFirstUser" | "listProfiles">;
  mcpStore: MarkServerPrivateDeps["mcpStore"] &
    TrustServerDeps["mcpStore"] &
    ReviewToolChangeDeps["mcpStore"];
}

export function mcpCli(io: CliIo, loadDeps: LoadDeps<McpCliDeps>) {
  return subcommands({
    name: "mcp",
    description: "Decide what a tool server may run and which profiles get its data.",
    cmds: {
      private: command({
        name: "private",
        description:
          "Offer a server's tools only to private profiles that name it, and its secrets to no skill. Removing the server is the only way back.",
        args: {
          server: positional({
            type: identifier("server"),
            displayName: "server",
            description: "The name given to /mcp add.",
          }),
        },
        handler: async ({ server }) => markPrivate(server, await loadDeps(), io),
      }),
      trust: command({
        name: "trust",
        description:
          "Let a stdio server's program run with Cogmo's own rights, so it can read Cogmo's secrets. Removing the server is the only way back.",
        args: {
          server: positional({
            type: identifier("server"),
            displayName: "server",
            description: "The name given to /mcp add.",
          }),
        },
        handler: async ({ server }) => trust(server, await loadDeps(), io),
      }),
      approve: command({
        name: "approve",
        description:
          "Show all that changed in a tool since you approved it, and approve that change with the revision printed under it. For a change too large for a chat.",
        args: {
          server: positional({
            type: identifier("server"),
            displayName: "server",
            description: "The name given to /mcp add.",
          }),
          tool: positional({
            // A server may name a tool with a leading `-`, given after `--`.
            type: text,
            displayName: "tool",
            description: "The tool, as /mcp pending names it.",
          }),
          revision: optionalOption({
            long: "revision",
            type: identifier("revision"),
            description: "Approve this revision, as printed under the change.",
          }),
        },
        handler: async (args) => approveChange(args, await loadDeps(), io),
      }),
    },
  });
}

async function markPrivate(name: string, deps: McpCliDeps, io: CliIo): Promise<number> {
  const user = await deps.runInTx((tx) => deps.agentStore.getFirstUser(tx));
  if (!user) {
    io.err("No user found. Run `cogmo setup` first.");
    return 1;
  }
  const result = await markServerPrivate(deps, { userId: user.id, name });
  return result.match(
    ({ server, marked, offeredTo, withheldFrom, sharingSecrets }) => {
      io.out(`Tool server "${server.name}" is ${marked ? "private" : "already private"}.`);
      io.out(
        offeredTo.length > 0
          ? `Named by these private profiles, which get the tools their entries match: ${names(offeredTo)}`
          : `No private profile names it yet: put it in one's tool set, such as 'mcp__${server.name}__*', and mark the profile with \`cogmo profile private\`.`,
      );
      if (withheldFrom.length > 0) {
        io.out(`Withheld from these, which aren't private: ${names(withheldFrom)}`);
      }
      const secrets = secretNamesOf(server.config);
      if (secrets.length > 0) io.out(`Refused to skills: ${secrets.join(", ")}`);
      if (sharingSecrets.length > 0) {
        io.err(
          `warning: these use one of its secrets and aren't private, so their tools may reach the same data: ${sharingSecrets.map((s) => s.name).join(", ")}`,
        );
      }
      return 0;
    },
    ({ known }) => {
      io.err(unknownServer(name, known));
      return 1;
    },
  );
}

async function trust(name: string, deps: McpCliDeps, io: CliIo): Promise<number> {
  const result = await trustServer(deps, name);
  return result.match(
    ({ server, config, trusted }) => {
      io.out(`Tool server "${name}" is ${trusted ? "trusted" : "already trusted"}.`);
      io.out(`It runs: ${JSON.stringify([config.command, ...config.args])}`);
      const secrets = secretNamesOf(config);
      if (secrets.length > 0) io.out(`It is given: ${secrets.join(", ")}`);
      if (server.approvalStatus !== "approved") io.out(`Next, in chat: /mcp approve ${name}`);
      return 0;
    },
    (error) => {
      io.err(
        match(error)
          .with({ kind: "unknown_server" }, ({ known }) => unknownServer(name, known))
          .with(
            { kind: "not_stdio" },
            () => `Tool server "${name}" is reached over HTTP and runs nothing here to trust.`,
          )
          .exhaustive(),
      );
      return 1;
    },
  );
}

async function approveChange(
  { server, tool, revision }: { server: string; tool: string; revision: string | undefined },
  deps: McpCliDeps,
  io: CliIo,
): Promise<number> {
  const label = `"${server}.${tool}"`;
  const result = await reviewToolChange(deps, { serverName: server, toolName: tool, revision });
  return result.match(
    (review) => {
      match(review)
        .with({ kind: "approved" }, () => io.out(`Tool ${label} approved.`))
        .with({ kind: "changed" }, ({ changes, schemaHash }) => {
          io.out(
            `Tool ${label} changed since you approved it. What follows is the server's own text, which the agent would read:`,
          );
          for (const change of changes) io.out(change);
          io.out(
            `To approve it: ${reviewToolChangeCommand({ serverName: server, toolName: tool, revision: schemaHash })}`,
          );
        })
        .exhaustive();
      return 0;
    },
    (error) => {
      io.err(
        match(error)
          .with({ kind: "unknown_server" }, ({ known }) => unknownServer(server, known))
          .with({ kind: "unknown_tool" }, () => `Tool server "${server}" has no tool "${tool}".`)
          .with(
            { kind: "nothing_changed" },
            () =>
              `Tool ${label} has no change to show. In chat, /mcp approve ${server} ${tool} approves one that waits.`,
          )
          .with(
            { kind: "outdated_revision" },
            () =>
              `That isn't what ${label} is now, so nothing was approved. Run the command without --revision to see it.`,
          )
          .exhaustive(),
      );
      return 1;
    },
  );
}

function unknownServer(name: string, known: ReadonlyArray<string>): string {
  return known.length === 0
    ? "No tool server is configured. Add one in chat with /mcp add."
    : `No tool server named "${name}". Servers: ${known.join(", ")}`;
}

/** With ids, since an org profile and the user's own can share a name. */
function names(profiles: ReadonlyArray<Profile>): string {
  return profiles.map(({ name, id }) => `${name} (${id})`).join(", ");
}
