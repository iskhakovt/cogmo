/**
 * `cogmo secrets <command>` — replace a stored credential
 * (design/infrastructure.md → Replacing a secret).
 */

import { command, rest, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import {
  type ReplaceSecretDeps,
  type ReplaceSecretError,
  replaceSecret,
} from "../secrets/replace-secret.js";
import { type CliIo, EXIT_USAGE, type LoadDeps } from "./run.js";

export type SecretsCliDeps = ReplaceSecretDeps;

export function secretsCli(io: CliIo, loadDeps: LoadDeps<SecretsCliDeps>) {
  return subcommands({
    name: "secrets",
    description: "Manage the credentials stored in cogmo's database.",
    cmds: {
      set: command({
        name: "set",
        description:
          "Replace a stored secret's value, read from standard input or, on a terminal, asked for without showing it.",
        args: {
          // Everything given, options too: cmd-ts prints one it doesn't know,
          // and that could be the value.
          given: rest({
            displayName: "name",
            description:
              "One secret already stored, such as llm_provider:anthropic. The value is never an argument.",
          }),
        },
        examples: [
          {
            description: "From a file",
            command: "cogmo secrets set llm_provider:anthropic < key.txt",
          },
        ],
        handler: async ({ given }) => {
          const [name, ...others] = given;
          if (name === undefined || name.startsWith("-") || others.length > 0) {
            io.err(
              "error: give the secret's name and nothing else. The value is never an argument, where other processes and the shell's history can see it: pipe it in, or run the command on a terminal.",
            );
            return EXIT_USAGE;
          }
          return set(name, await loadDeps(), io);
        },
      }),
    },
  });
}

async function set(name: string, deps: SecretsCliDeps, io: CliIo): Promise<number> {
  const replaced = await replaceSecret(deps, { name });
  if (replaced.isErr()) {
    io.err(describe(replaced.error, name));
    return 1;
  }
  io.out(`Replaced the secret "${name}".`);
  io.out(
    "Restart `cogmo serve` if it is running: it keeps the old value of model, image, web search, MCP and channel keys until then. Claude Code, voice and skill secrets apply from their next use.",
  );
  return 0;
}

function describe(e: ReplaceSecretError, name: string): string {
  return match(e)
    .with({ kind: "unknown_name" }, ({ known }) =>
      [
        `No secret with that name is stored. This command only replaces one; \`cogmo setup\`, \`cogmo provider add\` and \`cogmo image-provider add\` store new ones.`,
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
    .with({ kind: "empty_value" }, () => "The value is empty. Nothing changed.")
    .with({ kind: "cancelled" }, () => "Cancelled. Nothing changed.")
    .exhaustive();
}
