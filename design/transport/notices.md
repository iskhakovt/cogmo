# Notices `[confirmed]`

A notice is a text of Cogmo's own, which asks for nothing and answers nobody. It is put into a chat once at most, or told to the agent alone, and its row says what became of it.

## The record

A `notices` row, in the agent's store:

```
notices (
  kind,                           -- what it is about: skill_result, coding_failure, skill_rejection, approvals_withdrawn, pipeline_run, pipeline_gate, turn
  key UNIQUE,                     -- what it is the one notice of (Keys)
  status,                         -- sending | sent | failed | skipped | unposted
  reason,                         -- nullable: set iff failed or skipped
  conversation_id, text,          -- nullable: null iff skipped
  subject,                        -- nullable: the name its heading gives; null where skipped or no agent is told
  profile_id,                     -- nullable: the profile it was made for: a skill's, or the one that delegated the task; null where subject is
  origin,                         -- nullable: whose words it holds, as messages.origin; null is unknown
  shown_message_id                -- nullable: the user row whose turn context told the agent
)
```

**Keys.** A notice about a row is keyed by it: `skill-result:<run id>`, `coding-failure:<task id>`, `skill-rejection:<task id>`, `pipeline-run:<run id>` (a run ends once). A gate's or a turn's is keyed by the activity that sends it (`activityKey`, the same for all its attempts), since each can owe several. Withdrawn approvals have a key of their own each time: the withdrawal commits before, and nothing repeats it.

**`unposted`** is a failed coding task's row that no chat is sent: the task's progress showed the failure, or nothing did.

`origin` is written with the row, a task's as it was delegated, so a profile that later changes its class doesn't change who may be told. The kinds no agent is told of have none. A gate's text is also read in its conversation's history, by the owner alone.

```
owed ──placed──▶ sending ──a chat has it──▶ sent
         │          └──no chat took it, or the outcome is lost──▶ failed
         ├──no reachable chat, or never placed──▶ skipped
         └──for the agent alone──▶ unposted
```

| Transition | By | Guard | Writes |
|-|-|-|-|
| insert → `sending` | `sendNotice`, in the transaction that decides where it goes | no row under the key | the conversation, the text, for whom it is |
| insert → `skipped` | `sendNotice` for a skill's result no chat can take (`no_reachable_channel`), `giveUpNotice` once its attempts are out (`not_placed`) | no row under the key | |
| insert → `unposted` | `announceTaskFailure`, for a failure it posts nowhere | no row under the key | as for `sending` |
| `sending` → `sent`, or `failed: no_open_chat` / `post_failed` | `sendNotice`, after the send | `status = 'sending'` | |
| `sending` → `failed: outcome_lost` | an attempt that finds the row `sending`, `giveUpNotice`, or `settleLostNotices` at start, before anything can send | `status = 'sending'` | none sends |
| shown | the preparation of the conversation's next chat turn, storing its context | `sent`, `failed` or `unposted`, not yet shown, and the turn's profile may be told | `shown_message_id` |

`post_failed` is a send that ended in an error, `outcome_lost` one whose end nobody recorded. The price of sending once is that neither is tried again, since the chat may have it.

| Failure mode | State left | Why it is safe, or the residual |
|-|-|-|
| The sender dies before its insert | no row | a retry starts over |
| It dies after the insert, before or after the send | `failed: outcome_lost`, by the retry or the next start | `[residual]` the text can be lost; an agent that is told hears that the user may not have it |
| Its attempts run out before the insert | `skipped: not_placed` for a skill's result, no row for the others | `[residual]` no text in any chat, and no agent is told; logged |
| `giveUpNotice`'s attempts run out too | no row, or `sending` | `[residual]` logged; no turn is told |
| Two attempts run at once | one row | the second finds it: it settles a `sending` one as `outcome_lost`, which then stands over the first's outcome. `[residual]` a text that arrived is recorded as lost |
| The send ends with an error: the chat refused it, or its answer was lost | `failed: post_failed` | logged. `[residual]` the chat may have it all the same, which nothing depends on: none sends it again, and an agent that is told hears that the user may not have it. With two chats, one that took it makes it `sent` |
| The same for narrowed stages | `owed` again only once every chat refused it | `[residual]` where an answer was lost they stay `sent`, and the chat may not have it |
| The router delivers a pipeline's or a turn's notice to a Direct address no client owns, or whose client was revoked meanwhile | `sent` | `[residual]` the adapter drops it with a log line, as it does a reply |
| The conversation has no open chat, or none whose channel posts that kind, or its chat moved on before a skill's result was sent | `failed: no_open_chat` | `[residual]` no text there; the next turn of that conversation that may be told is. A gate's news is in the conversation's history on its web page all the same, where a web tab, which no notice is sent to, reads it |
| A failed task has no profile recorded, as one delegated before the column has | no `unposted` row, or one about nobody | `[residual]` the agent isn't told; the user is, as before |
| `announceTaskFailure`'s attempts run out | no row | `[residual]` neither a chat nor the agent is told; logged, and the task's row keeps the reason |
| A turn is prepared while the row is `sending` | not shown | the first turn after the send's end that may be told shows or counts it |
| Preparation is retried after its commit | shown | the first attempt's stored context is kept |

## Texts

What Cogmo itself puts into a chat, and what is known of it afterwards.

| Text | Recorded | After a crash in the send | The agent hears |
|-|-|-|-|
| A scheduled skill's result ([skills-runs.md](../skills-runs.md#scheduled-results-confirmed)) | `notices`, before the send | `outcome_lost`, not sent again | yes |
| A skills-repo task's failure ([coding-delegation.md](../coding-delegation.md#the-fix-pass)) | `notices` | `outcome_lost` | yes |
| Any other failed task of a conversation, in its progress message or nowhere | `notices`, `unposted` | nothing is sent | yes |
| A register rejected after a coding task ([skills-deploy.md](../skills-deploy.md#notifications-and-undo)) | `notices` | `outcome_lost` | no |
| MCP tools that lost their approval ([mcp.md](../integrations/mcp.md#schema-pins)) | `notices` | `outcome_lost` | the calling turn, from the tool |
| Pipeline stages with fewer tools ([pipelines.md](../pipelines.md)) | `tools_notice`, before the send | not sent again | no |
| A pipeline run's or gate's news ([pipelines.md](../pipelines.md)) | `notices` | `outcome_lost` | no |
| A turn in cooldown, paused or failed ([turn-workflow.md](../turn-workflow.md)) | `notices` | `outcome_lost` | no |

The narrowed stages have no `notices` row: they are told once per user, in a private chat rather than a conversation, and the definitions' `tools_notice` already says what is owed.

**What the agent hears.** The two kinds it is told of lead its next turn's [context](../prompt-caching.md#turn-context-confirmed) in a section each, the ten newest of a kind with a count of the rest (`loadTurnNotices`). Who may be told is [memory.md → Beyond memory](../memory.md#beyond-memory-confirmed)'s rule. Both count as activity of their conversation where a chat was sent them, so an answer to one lands in the conversation that knows of it.

Not notices: a question with buttons (a gate, a plan, a draft card, a deploy, a boundary prompt), which waits for an answer; a reply and what is part of it, which keeps its own retries; a command's answer; and the warning about an [unreadable schedule](../scheduling.md#unreadable-schedules), a prompt that asks the agent for a correction.
