---
name: next
description: Lists up to 10 tasks from the Next section of todo.md, highest priority first, and asks which one to work on. Use when picking up the next task.
---

Read `todo.md`. Pick up to 10 tasks from "Next", highest priority first (`p1` > `p2` > `p3`).

Present them as a numbered list, each with:
- What the task is
- One line of context — why it matters or what it unblocks

Then ask me which one I want to work on (or if I want to see more options / do something else).

When a task is completed, follow `AGENTS.md` → Task Tracking: delete the entry, check off `progress.md`, add a changelog fragment (none for a docs-only PR), all in the PR that does the work.
