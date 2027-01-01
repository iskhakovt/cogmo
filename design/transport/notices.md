# Notices `[confirmed]`

A notice is a text Cogmo itself puts into a chat, which asks for nothing and answers nobody. It is sent once at most, and its row says what became of it.

Scheduled skills' results are notices today. The other texts still go out on their own paths (Texts below).

## The record

A `notices` row, in the agent's store:

```
notices (
  kind,                           -- skill_result
  key UNIQUE,                     -- what it is the one notice of: skill-result:<run id>
  status,                         -- sending | sent | failed | skipped
  reason,                         -- nullable: set iff failed or skipped
  conversation_id, text,          -- nullable: null iff skipped
  subject,                        -- nullable: the name its heading gives; null where skipped
  profile_id,                     -- nullable: the profile it was made for; null where skipped
  origin,                         -- nullable: whose words it holds, as messages.origin; null is unknown
  shown_message_id                -- nullable: the user row whose turn context told the agent
)
```

`origin` is written with the row, so a profile that later changes its class doesn't change who may be told.

```
owed ──placed──▶ sending ──a chat has it──▶ sent
         │          └──no chat took it, or the outcome is lost──▶ failed
         └──no reachable chat, or never placed──▶ skipped
```

| Transition | By | Guard | Writes |
|-|-|-|-|
| insert → `sending` | `sendNotice`, in the transaction that decides where it goes | no row under the key | the conversation, the text, for whom it is |
| insert → `skipped` | `sendNotice` where there is no chat (`no_reachable_channel`), `giveUpNotice` once the sender's attempts are out (`not_placed`) | no row under the key | |
| `sending` → `sent`, or `failed: no_open_chat` / `post_failed` | `sendNotice`, after the send | `status = 'sending'` | |
| `sending` → `failed: outcome_lost` | an attempt that finds the row `sending`, or `giveUpNotice` | `status = 'sending'` | neither sends |
| shown | the preparation of the conversation's next chat turn, storing its context | `sent` or `failed`, not yet shown, and the turn's profile may be told | `shown_message_id` |

The row is committed as `sending` before the send, and only the attempt that inserted it sends. The price is a send whose outcome is lost: it isn't tried again, since the chat may have it.

| Failure mode | State left | Why it is safe, or the residual |
|-|-|-|
| The sender dies before its insert | no row | a retry starts over |
| It dies after the insert, before or after the send | `failed: outcome_lost`, by the retry | `[residual]` the text can be lost; the agent is told the user may not have it |
| Its attempts run out before the insert | `skipped: not_placed` | `[residual]` no text in any chat; logged |
| `giveUpNotice`'s attempts run out too | no row, or `sending` | `[residual]` logged; no turn is told |
| Two attempts run at once | one row | the second finds it: it settles a `sending` one as `outcome_lost`, which then stands over the first's outcome. `[residual]` a text that arrived is recorded as lost |
| The chat refuses it | `failed: post_failed` | logged. With two chats, one that took it makes it `sent` |
| The chat moves on between the insert and the send | `failed: no_open_chat` | `[residual]` no text there; the next turn of the conversation it was placed in that may be told is |
| A turn is prepared while the row is `sending` | not shown | the first turn after the send's end that may be told shows or counts it |
| Preparation is retried after its commit | shown | the first attempt's stored context is kept |

## Texts

What Cogmo itself puts into a chat, and what is known of it afterwards.

| Text | Recorded | After a crash in the send | The agent hears |
|-|-|-|-|
| A scheduled skill's result ([skills-runs.md](../skills-runs.md#scheduled-results-confirmed)) | `notices`, before the send | `outcome_lost`, not sent again | yes |
| A skills-repo task's failure ([coding-delegation.md](../coding-delegation.md)) | the task's reason, not the send | lost | no |
| A register rejected after a coding task ([skills-deploy.md](../skills-deploy.md#notifications-and-undo)) | no | lost | no |
| MCP tools that lost their approval ([mcp.md](../integrations/mcp.md#schema-pins)) | the approvals, not the send | lost | the calling turn, from the tool |
| Pipeline stages with fewer tools ([pipelines.md](../pipelines.md)) | `tools_notice`, after the send | sent again at the next start | no |
| A pipeline run's or gate's news ([pipelines.md](../pipelines.md)) | no | sent again | no |
| A turn in cooldown, paused or failed ([turn-workflow.md](../turn-workflow.md)) | no | sent again | no |

Not notices: a question with buttons (a gate, a plan, a draft card, a deploy, a boundary prompt), which waits for an answer; a reply and what is part of it, which keeps its own retries; a command's answer; and the warning about an [unreadable schedule](../scheduling.md#unreadable-schedules), a prompt that asks the agent for a correction.
