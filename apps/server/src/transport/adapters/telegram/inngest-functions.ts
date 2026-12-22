/** The Inngest function a Telegram channel serves: skill deploy outcomes. */

import type { Bot } from "grammy";
import { skillsDeployOutcome } from "../../../inngest/events.js";
import type { AdapterDeps, AdapterSetupResult } from "../../adapter-module.js";
import { postSkillsDeployOutcome } from "./skills-deploy-outcome-poster.js";

export function telegramFunctions(deps: AdapterDeps, bot: Bot): AdapterSetupResult["functions"] {
  const { inngest, channelId } = deps;
  const functions: AdapterSetupResult["functions"] = [];
  // Skill deploy outcomes — listen on skills/deploy/outcome and post the
  // outcome into the originating conversation's session: what went live
  // with a Disable button, a pending deploy with Approve / Deny, or the
  // rejection's errors. The register has already returned; a tap routes
  // straight to transport.skills.
  if (deps.skillsDeploy) {
    const { runInTx, transportStore } = deps.skillsDeploy;
    functions.push(
      inngest.createFunction(
        {
          id: `telegram-skills-deploy-outcome-${channelId}`,
          triggers: [skillsDeployOutcome],
          retries: 0,
        },
        async ({ event }) =>
          postSkillsDeployOutcome({
            event: event.data,
            channelId,
            runInTx,
            transportStore,
            sendMessage: (chatId, text, opts) => bot.api.sendMessage(chatId, text, opts),
          }),
      ),
    );
  }

  return functions;
}
