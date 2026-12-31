**A memory keeps the class it was spoken under.** The class of the speaking profile is recorded with each turn and with each memory a tool or skill stages, in the new `turn_origins` table and on `pending_memories`. The Observer and the drain label facts with it, so moving a profile to another class, or deleting it, no longer changes who may read what it said before. Where the class changed as a turn was being prepared, the turn's facts are stored without an origin and shown to no profile.

The Observer no longer learns from what a turn read back from memory, and gets the previous turn as context only if both were spoken under the same class.

**Operators:** turns the Observer hadn't read before the upgrade, and memories still waiting to be classified, have no recorded class and stay hidden until `cogmo memory` settles them ([deploy.md](../deploy.md#repairing-older-memories)). Migration: `0146_turn_origins`.
