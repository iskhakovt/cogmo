/**
 * `cogmo profile <command>` — what chat commands can't change about a profile:
 * its tool set, on org profiles as on the user's own.
 */

import {
  command,
  extendType,
  flag,
  positional,
  restPositionals,
  subcommands,
  type Type,
} from "cmd-ts";
import { match } from "ts-pattern";
import { type FindProfileError, findProfile } from "../agent/profile/find-profile.js";
import { setProfileTools } from "../agent/profile/set-profile-tools.js";
import type { AgentStore, Profile } from "../agent/store/index.js";
import { toolPatternProblem } from "../agent/tool-matchers.js";
import type { Transactor } from "../db/index.js";
import { identifier, text } from "./args.js";
import { type CliIo, EXIT_USAGE, type LoadDeps } from "./run.js";

export interface ProfileCliDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getFirstUser" | "listProfiles" | "updateProfile">;
}

const profileArg = positional({
  type: text,
  displayName: "profile",
  description: "A profile's name, or its id where two share a name.",
});

/** An entry of a tool set. No tool's name holds a space, so one there is a whole list in one pair of quotes. */
const toolEntry: Type<string, string> = extendType(identifier("tool"), {
  displayName: "tool",
  async from(value) {
    if (/\s/.test(value)) {
      throw new Error(`expected one tool or pattern, got "${value}": quote each by itself`);
    }
    const problem = toolPatternProblem(value);
    if (problem !== null) throw new Error(`not a valid pattern: ${problem}`);
    return value;
  },
});

export function profileCli(io: CliIo, loadDeps: LoadDeps<ProfileCliDeps>) {
  return subcommands({
    name: "profile",
    description: "Show profiles and set what tools each may use.",
    cmds: {
      list: command({
        name: "list",
        description: "Show the profiles with their tool sets.",
        args: {},
        handler: async () => listProfiles(await loadDeps(), io),
      }),
      tools: command({
        name: "tools",
        description:
          "Replace a profile's tool set, or show it when no tool is given. A tool added is offered from the next turn; one removed stops at the next call.",
        args: {
          profile: profileArg,
          none: flag({ long: "none", description: "Leave the profile without tools." }),
          tools: restPositionals({
            type: toolEntry,
            displayName: "tool",
            description: "A tool's name or a pattern such as 'mcp__github__*'. Quote patterns.",
          }),
        },
        examples: [
          {
            description: "Two built-ins and one tool server",
            command: "cogmo profile tools research web_search fetch_url 'mcp__github__*'",
          },
        ],
        handler: async (args) => {
          if (args.none && args.tools.length > 0) {
            io.err("error: give tools or --none, not both");
            return EXIT_USAGE;
          }
          const deps = await loadDeps();
          return args.none || args.tools.length > 0
            ? setTools({ profile: args.profile, toolSet: args.tools }, deps, io)
            : showTools(args.profile, deps, io);
        },
      }),
    },
  });
}

async function listProfiles(deps: ProfileCliDeps, io: CliIo): Promise<number> {
  const user = await firstUser(deps, io);
  if (user === null) return 1;
  const profiles = await deps.runInTx((tx) => deps.agentStore.listProfiles(tx, user.id));
  io.out("name\tid\towner\ttools");
  for (const p of profiles) {
    io.out([p.name, p.id, p.userId === null ? "org" : "user", describeTools(p)].join("\t"));
  }
  return 0;
}

async function showTools(nameOrId: string, deps: ProfileCliDeps, io: CliIo): Promise<number> {
  const user = await firstUser(deps, io);
  if (user === null) return 1;
  const found = await deps.runInTx((tx) =>
    findProfile(tx, deps.agentStore, { userId: user.id, nameOrId }),
  );
  return found.match(
    (profile) => {
      for (const tool of profile.toolSet) io.out(tool);
      if (profile.toolSet.length === 0) io.err("(no tools)");
      return 0;
    },
    (e) => refuse(e, nameOrId, io),
  );
}

async function setTools(
  args: { profile: string; toolSet: ReadonlyArray<string> },
  deps: ProfileCliDeps,
  io: CliIo,
): Promise<number> {
  const user = await firstUser(deps, io);
  if (user === null) return 1;
  const set = await setProfileTools(deps, {
    userId: user.id,
    nameOrId: args.profile,
    toolSet: args.toolSet,
  });
  return set.match(
    (profile) => {
      io.out(`Profile "${profile.name}" may use: ${describeTools(profile)}`);
      const excluding = profile.toolSet.filter((entry) => entry.startsWith("!"));
      if (excluding.length > 0 && profile.toolSet.length > 1) {
        io.err(
          `warning: a tool is allowed when any one entry matches it, so ${excluding.join(", ")} takes nothing away from the other entries. Name the tools you want instead.`,
        );
      }
      return 0;
    },
    (e) => refuse(e, args.profile, io),
  );
}

/** The tool set on one line, an entry that holds a space in quotes. */
function describeTools({ toolSet }: Profile): string {
  if (toolSet.length === 0) return "(none)";
  return toolSet.map((entry) => (/\s/.test(entry) ? JSON.stringify(entry) : entry)).join(" ");
}

async function firstUser(deps: ProfileCliDeps, io: CliIo): Promise<{ id: string } | null> {
  const user = await deps.runInTx((tx) => deps.agentStore.getFirstUser(tx));
  if (user) return user;
  io.err("No user found. Run `cogmo setup` first.");
  return null;
}

function refuse(e: FindProfileError, nameOrId: string, io: CliIo): number {
  io.err(
    match(e)
      .with(
        { kind: "unknown_profile" },
        ({ known }) => `No profile named "${nameOrId}". Profiles: ${known.join(", ")}`,
      )
      .with(
        { kind: "ambiguous_profile" },
        ({ ids }) => `Two profiles are named "${nameOrId}": give one's id, ${ids.join(" or ")}.`,
      )
      .exhaustive(),
  );
  return 1;
}
