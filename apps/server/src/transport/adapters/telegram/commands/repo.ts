/** `/repo`: repositories registered for coding delegation. */

import { describeCheck } from "../../../../agent/coding/verify-command.js";
import type { Transport } from "../../../transport.js";
import { fitTelegramMessage, packTelegramMessages } from "../message-limit.js";
import type { RepoDialogs } from "../repo-dialog.js";
import { errorMessage, type TelegramCommandContext } from "./reply.js";

const USAGE =
  "Usage: /repo [list|add [<name> <local_path> <remote_url> [<check command>]]|remove <name>]\n" +
  "  /repo add (no args) → guided dialog: clones via the bot PAT\n" +
  "  /repo add <name> <path> <url> [<check command>] → register an already-cloned repo\n" +
  "Cogmo runs the check command on a task's work before it opens the pull request.";

/** `/repo add`'s arguments. The check command is the rest of the message, but for spaces around it. */
const ADD_ARGS = /^\S+\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/;

export async function handleRepo(
  transport: Transport,
  ctx: TelegramCommandContext,
  repoDialogs?: RepoDialogs,
): Promise<void> {
  const text = (ctx.match ?? "").trim();
  const args = text.split(/\s+/).filter(Boolean);
  const subcommand = args[0]?.toLowerCase() ?? "list";

  if (subcommand === "list") {
    const res = await transport.repos.list();
    if (res.isErr()) {
      await ctx.reply(errorMessage(res.error));
      return;
    }
    if (res.value.length === 0) {
      await ctx.reply(
        "No repos registered. Add one with:\n  /repo add — guided clone\n  /repo add <name> <path> <url> [<check command>] — register existing clone",
      );
      return;
    }
    const lines = res.value.map(
      (r) =>
        `${r.name} — ${r.localPath} (branch: ${r.defaultBranch}), check: ${describeCheck(r.verifyCommand)}`,
    );
    for (const message of packTelegramMessages(["Repos:", ...lines])) await ctx.reply(message);
    return;
  }

  if (subcommand === "add") {
    // No positional args → guided dialog. When the FSM isn't
    // wired (e.g. unit tests for the positional path), fall through to the
    // usage hint so the operator gets a clear nudge instead of silence.
    if (args.length === 1) {
      if (repoDialogs) {
        await repoDialogs.start(ctx);
        return;
      }
      await ctx.reply(USAGE);
      return;
    }
    const [, name, localPath, remoteUrl, verifyCommand] = ADD_ARGS.exec(text) ?? [];
    if (!name || !localPath || !remoteUrl) {
      await ctx.reply(USAGE);
      return;
    }
    const res = await transport.repos.add({
      name,
      localPath,
      remoteUrl,
      ...(verifyCommand !== undefined && { verifyCommand }),
    });
    if (res.isErr()) {
      await ctx.reply(errorMessage(res.error));
      return;
    }
    await ctx.reply(
      fitTelegramMessage(
        `Repo "${res.value.name}" added.\n` +
          `Check: ${describeCheck(res.value.verifyCommand)}\n` +
          `Remote: ${res.value.remoteUrl}\n` +
          `Path: ${res.value.localPath}`,
      ),
    );
    return;
  }

  if (subcommand === "remove" || subcommand === "rm") {
    const name = args[1];
    if (!name) {
      await ctx.reply(USAGE);
      return;
    }
    const res = await transport.repos.remove(name);
    if (res.isErr()) {
      await ctx.reply(errorMessage(res.error));
      return;
    }
    await ctx.reply(`Repo "${name}" removed.`);
    return;
  }

  await ctx.reply(USAGE);
}
