import { Bot, type Context } from "grammy";
import { z } from "zod";
import { loadCodingProgressSnapshot } from "../../../agent/coding/progress-snapshot.js";
import { logger, maskInLogs } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { AdapterDeps, AdapterModule, AdapterSetupResult } from "../../adapter-module.js";
import { TelegramAdapter } from "./adapter.js";
import { registerCallbackQueries } from "./callback-routes.js";
import { createCodingProgressFollower } from "./coding-progress-follower.js";
import { publishCommandMenu, registerCommands } from "./command-routes.js";
import { commandComposer } from "./forwarded.js";
import { createInboundDispatch } from "./inbound-dispatch.js";
import { linkPreviewGate } from "./link-previews.js";
import { registerMessageHandlers } from "./message-handlers.js";
import { privateChatGate } from "./private-chat-gate.js";
import { ProfileDialogs } from "./profile-dialog.js";
import { sendQuestion } from "./question-poster.js";
import { renderTelegramHtml } from "./render.js";
import { RepoDialogs } from "./repo-dialog.js";
import { senderGate } from "./sender-gate.js";

export const channelType = "telegram";

/** grammY's default Bot API server. */
const TELEGRAM_API_ROOT = "https://api.telegram.org";

/** `channels.credentials` once the registry has resolved its secret references. */
const TelegramCredentialsSchema = z.object({
  token: z.string().min(1),
  /** A self-hosted Bot API server; Telegram's own when absent or empty. */
  apiRoot: z.string().optional(),
});

/** An update's id and kind, the field Telegram names its content by. The content stays out of the log. */
function updateFields(update: Context["update"]): { updateId: number; updateKind?: string } {
  const kind = Object.keys(update).find((key) => key !== "update_id");
  return { updateId: update.update_id, ...(kind !== undefined && { updateKind: kind }) };
}

export async function setup(deps: AdapterDeps): Promise<AdapterSetupResult> {
  const { credentials, transport, attachments, boundary } = deps;
  const parsed = TelegramCredentialsSchema.safeParse(credentials);
  if (!parsed.success) {
    throw new Error(`telegram credentials: ${z.prettifyError(parsed.error)}`);
  }
  const { token } = parsed.data;
  // A Bot API error's text can echo the token bare, which no URL shape catches.
  maskInLogs(token);
  // An empty apiRoot means Telegram's own server, for the bot and its file downloads alike.
  const apiRoot = parsed.data.apiRoot || TELEGRAM_API_ROOT;
  const bot = new Bot(token, { client: { apiRoot } });
  bot.api.config.use(linkPreviewGate(deps.linkPreviewsOff));
  const coding = deps.codingProgress;
  const codingProgress = coding
    ? createCodingProgressFollower(
        {
          registry: coding.streamingRegistry,
          snapshot: (taskId) =>
            loadCodingProgressSnapshot(
              { runInTx: coding.runInTx, store: coding.codingStore },
              taskId,
            ),
        },
        {
          sendMessage: (chatId, text) => bot.api.sendMessage(chatId, text),
          editMessageText: (chatId, messageId, text) =>
            bot.api.editMessageText(chatId, messageId, text),
          ask: (chatId, question) =>
            sendQuestion((text, opts) => bot.api.sendMessage(chatId, text, opts), question),
        },
      )
    : null;
  const adapter = new TelegramAdapter(bot, attachments, codingProgress);
  const profileDialogs = new ProfileDialogs();
  const repoDialogs = new RepoDialogs();
  // Ahead of every handler, so nothing runs outside a private chat or for a
  // sender the channel doesn't admit.
  bot.use(privateChatGate());
  bot.use(senderGate(transport));
  // Forwarded messages never run commands; they reach the message handlers below.
  registerCommands(commandComposer(bot), { transport, profileDialogs, repoDialogs });
  registerCallbackQueries(bot, transport);
  registerMessageHandlers(bot, {
    transport,
    token,
    apiRoot,
    profileDialogs,
    repoDialogs,
    dispatchInbound: createInboundDispatch({ transport, api: bot.api, boundary }),
  });

  bot.catch((err) => {
    logger.error(
      { err: loggableError(err.error), ...updateFields(err.ctx.update) },
      "telegram bot error",
    );
  });

  await publishCommandMenu(bot.api);

  adapter.startPolling();

  return { adapter };
}

export const telegramModule = {
  channelType,
  setup,
  renderOutput: renderTelegramHtml,
  questions: true,
} satisfies AdapterModule;
