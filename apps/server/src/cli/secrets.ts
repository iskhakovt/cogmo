/**
 * `cogmo secrets <command>` — replace a stored credential, or store a skill's
 * new one or the one an MCP server's config waits for
 * (design/infrastructure.md → Replacing a secret).
 */

import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import {
  type ReplaceSecretDeps,
  type ReplaceSecretError,
  replaceSecret,
} from "../secrets/replace-secret.js";
import { identifier } from "./args.js";
import type { CliIo, CommandTree, LoadDeps } from "./run.js";

export type SecretsCliDeps = ReplaceSecretDeps;

const USAGE =
  "use `cogmo secrets set <name>`, with the secret's name and nothing else. The value is never an argument, where other processes and the shell's history can see it: pipe it in.";

export function secretsCli(io: CliIo, loadDeps: LoadDeps<SecretsCliDeps>) {
  const set = command({
    name: "set",
    description:
      "Replace a stored secret's value with the one piped in, or store a new one for a skill or an MCP server.",
    args: {
      name: positional({
        type: identifier("name"),
        displayName: "name",
        description:
          "A secret already stored, such as llm_provider:anthropic; skill:<key> for a skill's own; or an mcp:<server>:<key> a server's config names.",
      }),
    },
    examples: [
      { description: "From a file", command: "cogmo secrets set llm_provider:anthropic < key.txt" },
      { description: "A skill's own", command: "cogmo secrets set skill:weather < key.txt" },
    ],
    handler: async ({ name }) => replace(name, await loadDeps(), io),
  });
  return withoutArgumentsShown(
    subcommands({
      name: "secrets",
      description: "Manage the credentials stored in cogmo's database.",
      cmds: { set },
    }),
  );
}

/** cmd-ts prints the arguments it rejects, and one of them could be the value. */
function withoutArgumentsShown(cmd: CommandTree): CommandTree {
  return {
    ...cmd,
    run: async (context) => {
      const result = await cmd.run(context);
      return result._tag === "ok"
        ? result
        : { ...result, error: { errors: [{ nodes: [], message: USAGE }] } };
    },
  };
}

async function replace(name: string, deps: SecretsCliDeps, io: CliIo): Promise<number> {
  const written = await replaceSecret(deps, { name });
  if (written.isErr()) {
    io.err(describe(written.error, name));
    return 1;
  }
  match(written.value)
    .with({ kind: "stored", owner: "mcp_server" }, () =>
      io.out(`Stored the secret "${name}". Its server reads it when it next connects.`),
    )
    .with({ kind: "stored", owner: "skill" }, () =>
      io.out(
        `Stored the secret "${name}". To use it, a skill lists that name under \`secrets\` in its SKILL.md.`,
      ),
    )
    .with({ kind: "replaced" }, () => {
      io.out(`Replaced the secret "${name}".`);
      io.out(
        "Restart `cogmo serve` if it is running: until then it may go on using the old value.",
      );
    })
    .exhaustive();
  return 0;
}

function describe(e: ReplaceSecretError, name: string): string {
  return match(e)
    .with({ kind: "unknown_name" }, ({ known }) =>
      [
        `No secret with that name is stored. This command stores a new one for a skill, named "skill:" and then up to 64 lower-case letters, digits, "-" and "_", starting with a letter or digit; and for an MCP server, when its config names an "mcp:" one, so add the server first. \`cogmo setup\`, \`cogmo provider add\` and \`cogmo image-provider add\` store the others.`,
        known.length === 0 ? "None is stored yet." : `Stored: ${known.join(", ")}`,
      ].join("\n"),
    )
    .with(
      { kind: "egress_ca" },
      () => `Cogmo makes "${name}" itself: replace it with \`cogmo skills rotate-egress-ca\`.`,
    )
    .with(
      { kind: "github_identity" },
      () =>
        `"${name}" holds a GitHub token together with its account and signing key: replace it with \`cogmo setup\`.`,
    )
    .with(
      { kind: "stored_meanwhile" },
      () =>
        `Another command stored "${name}" meanwhile. Nothing changed; run this again to replace it.`,
    )
    .with({ kind: "empty_value" }, () => "The value is empty. Nothing changed.")
    .with(
      { kind: "terminal" },
      () =>
        "The value is read from standard input, and a terminal would show it as you type: redirect it from a file that only you can read. Nothing changed.",
    )
    .with({ kind: "not_text" }, () => "The value isn't UTF-8 text. Nothing changed.")
    .exhaustive();
}
