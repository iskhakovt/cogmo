/** `cogmo mcp <command>` — what chat commands can't change about a tool server: its private mark. */

import { command, positional, subcommands } from "cmd-ts";
import * as R from "remeda";
import type { AgentStore, Profile } from "../agent/store/index.js";
import { secretNamesOf } from "../mcp/config.js";
import { type MarkServerPrivateDeps, markServerPrivate } from "../mcp/mark-server-private.js";
import { identifier } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface McpCliDeps extends MarkServerPrivateDeps {
  agentStore: Pick<AgentStore, "getFirstUser" | "listProfiles">;
}

export function mcpCli(io: CliIo, loadDeps: LoadDeps<McpCliDeps>) {
  return subcommands({
    name: "mcp",
    description: "Keep a tool server's data to the profiles meant to have it.",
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
      const names = profileNamer([...offeredTo, ...withheldFrom]);
      io.out(`Tool server "${server.name}" is ${marked ? "private" : "already private"}.`);
      io.out(
        offeredTo.length > 0
          ? `Offered to: ${names(offeredTo)}`
          : `Offered to no profile yet: name it in one's tool set, such as 'mcp__${server.name}__*', and mark the profile with \`cogmo profile private\`.`,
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
      io.err(
        known.length === 0
          ? "No tool server is configured. Add one in chat with /mcp add."
          : `No tool server named "${name}". Servers: ${known.join(", ")}`,
      );
      return 1;
    },
  );
}

/** Lists profiles by name, with the id where two of `all` share one. */
function profileNamer(all: ReadonlyArray<Profile>): (profiles: ReadonlyArray<Profile>) => string {
  const count = R.countBy(all, (profile) => profile.name);
  return (profiles) =>
    profiles.map(({ name, id }) => ((count[name] ?? 0) > 1 ? `${name} (${id})` : name)).join(", ");
}
