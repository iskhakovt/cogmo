/**
 * `cogmo profile <command>` — what chat commands can't change about a profile:
 * its tool set and its private mark, on org profiles as on the user's own.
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
import {
  type MarkProfilePrivateError,
  markProfilePrivate,
} from "../agent/profile/mark-profile-private.js";
import { privateToolReach } from "../agent/profile/private-tool-reach.js";
import { setProfileTools } from "../agent/profile/set-profile-tools.js";
import type { AgentStore, Profile } from "../agent/store/index.js";
import { isPlainToolPattern, namesServer } from "../agent/tool-matchers.js";
import type { Transactor } from "../db/index.js";
import type { McpServer } from "../mcp/config.js";
import type { McpStore } from "../mcp/store/index.js";
import { ATTACHMENT_PREFIXES } from "../transport/attachment-store.js";
import { identifier, text } from "./args.js";
import { type CliIo, EXIT_USAGE, type LoadDeps } from "./run.js";

export interface ProfileCliDeps {
  runInTx: Transactor;
  mcpStore: Pick<McpStore, "listServers">;
  agentStore: Pick<
    AgentStore,
    "getFirstUser" | "getDefaultProfile" | "listProfiles" | "markProfilePrivate" | "updateProfile"
  >;
}

const profileArg = positional({
  type: text,
  displayName: "profile",
  description: "A profile's name, or its id where two share a name.",
});

/** An entry of a tool set: one tool's name, or a pattern that can only mean what it says. */
const toolEntry: Type<string, string> = extendType(identifier("tool"), {
  displayName: "tool",
  async from(value) {
    if (!isPlainToolPattern(value)) {
      throw new Error(
        `expected one tool's name or one pattern, got "${value}": a pattern takes *, ?, alternatives such as {a,b} and a leading !. Quote each entry by itself`,
      );
    }
    return value;
  },
});

export function profileCli(io: CliIo, loadDeps: LoadDeps<ProfileCliDeps>) {
  return subcommands({
    name: "profile",
    description: "Show profiles, set what tools each may use, and mark one private.",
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
      private: command({
        name: "private",
        description:
          "Mark a profile private, for good: its conversations stay out of shared memory and learned rules, and only tools its tool set names are offered. Without --yes, says what that covers and what it doesn't, and changes nothing.",
        args: {
          profile: profileArg,
          yes: flag({ long: "yes", description: "Mark it. There is no way back." }),
        },
        handler: async (args) => markPrivate(args, await loadDeps(), io),
      }),
    },
  });
}

async function listProfiles(deps: ProfileCliDeps, io: CliIo): Promise<number> {
  const user = await firstUser(deps, io);
  if (user === null) return 1;
  const profiles = await deps.runInTx((tx) => deps.agentStore.listProfiles(tx, user.id));
  io.out("name\tid\towner\tprivate\ttools");
  for (const p of profiles) {
    const owner = p.userId === null ? "org" : "user";
    io.out([p.name, p.id, owner, p.private ? "yes" : "no", describeTools(p)].join("\t"));
  }
  return 0;
}

async function showTools(nameOrId: string, deps: ProfileCliDeps, io: CliIo): Promise<number> {
  const user = await firstUser(deps, io);
  if (user === null) return 1;
  const found = await deps.runInTx((tx) =>
    findProfile(tx, deps.agentStore, { userId: user.id, nameOrId }),
  );
  const servers = await deps.runInTx((tx) => deps.mcpStore.listServers(tx));
  return found.match(
    (profile) => {
      for (const tool of profile.toolSet) io.out(tool);
      if (profile.toolSet.length === 0) io.err("(no tools)");
      if (profile.private) reportReach(profile, io);
      else warnWithheld(profile, servers, io);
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
  // Read first: after the set is replaced, nothing may fail before the operator is told.
  const servers = await deps.runInTx((tx) => deps.mcpStore.listServers(tx));
  const set = await setProfileTools(deps, {
    userId: user.id,
    nameOrId: args.profile,
    toolSet: args.toolSet,
  });
  return set.match(
    (profile) => {
      io.out(`Profile "${profile.name}" may use: ${describeTools(profile)}`);
      if (profile.private) {
        reportReach(profile, io);
        return 0;
      }
      warnWithheld(profile, servers, io);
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

/** A shared profile that names a private server's tools gets none of them. */
function warnWithheld(profile: Profile, servers: ReadonlyArray<McpServer>, io: CliIo): void {
  const withheld = servers.filter((s) => s.private && namesServer(profile.toolSet, s.name));
  if (withheld.length === 0) return;
  io.err(
    `warning: private tool servers offer nothing to a profile that isn't private: ${withheld.map((s) => s.name).join(", ")}. Name them in one marked with \`cogmo profile private\`.`,
  );
}

async function markPrivate(
  args: { profile: string; yes: boolean },
  deps: ProfileCliDeps,
  io: CliIo,
): Promise<number> {
  const user = await firstUser(deps, io);
  if (user === null) return 1;
  const result = await markProfilePrivate(deps, {
    userId: user.id,
    nameOrId: args.profile,
    apply: args.yes,
  });
  return result.match(
    ({ kind, profile }) => {
      for (const line of match(kind)
        .with("already_private", () => [`Profile "${profile.name}" is already private.`])
        .with("marked", () => [`Profile "${profile.name}" is private.`, ...WHAT_THE_MARK_DOES])
        .with("would_mark", () => [
          `Marking profile "${profile.name}" private can't be undone. With --yes:`,
          ...WHAT_THE_MARK_DOES,
        ])
        .exhaustive()) {
        io.out(line);
      }
      const models = [profile.model, profile.summarizationModel, profile.extractionModel];
      io.out(
        `Its models: ${[...new Set(models.filter((m) => m !== null))].join(", ")}. One that browses the web by itself is a way out no tool set shows.`,
      );
      reportReach(profile, io);
      return 0;
    },
    (e) => refuse(e, args.profile, io),
  );
}

const WHAT_THE_MARK_DOES = [
  "- Nothing from its conversations, earlier turns included, goes to long-term memory, learned rules or core memory.",
  "- A turn or a memory extraction already running when it is marked can still finish what it was saving.",
  "- Its conversations can't be switched to another profile.",
  "- It can read the file workspace but not write to it, and can't define or activate pipelines or register skills.",
  "- Other profiles don't see its scheduled tasks.",
  "- In every profile, file tools and skills stop reaching stored images, documents and voice clips, and the Telegram bot stops showing link previews.",
  `- A workspace file saved under ${ATTACHMENT_PREFIXES.map((prefix) => `${prefix}/`).join(", ")} is hidden with them, in every profile: move it first.`,
  "- A tool server's tools still go to every other profile whose tool set matches them, unless the server is private too: `cogmo mcp private <server>`.",
  "- It is offered only the tools its tool set names, or a tool server's by a pattern such as 'mcp__mail__*'.",
  "- Memories, rules, core memory, files, pipelines and skills made before stay where they are.",
];

/** Which entries of a private profile's tool set reach outside, and which offer nothing. */
function reportReach({ toolSet }: Profile, io: CliIo): void {
  const { outside, closed, ignored } = privateToolReach(toolSet);
  if (outside.length > 0) {
    io.err(
      `warning: these may send what the profile reads somewhere else: ${outside.join(", ")}. Keep only those you mean to.`,
    );
  }
  if (closed.length > 0) {
    io.err(`note: not offered in a private profile: ${closed.join(", ")}`);
  }
  if (ignored.length > 0) {
    io.err(
      `note: a private profile offers only tools named in full or one server's, so these offer nothing: ${ignored.join(", ")}`,
    );
  }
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

function refuse(
  e: FindProfileError | MarkProfilePrivateError,
  nameOrId: string,
  io: CliIo,
): number {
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
      .with(
        { kind: "default_profile" },
        () =>
          `"${nameOrId}" is the profile new chats start with, so it can't be private. Create another with /profile new and mark that one.`,
      )
      .exhaustive(),
  );
  return 1;
}
