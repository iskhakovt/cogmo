**An observation carries every label of the facts it came from.** Hindsight builds observations from retained facts, and Cogmo asked for one per label, so an observation could lose the class of a restricted profile's fact and be recalled by other profiles. Facts are now consolidated only with facts of the same labels, and the observation keeps them all. A fact from a profile without a class is labelled `origin:unclassed`.

This covers what is retained from now on. Observations made earlier keep the labels they have.

**`cogmo migrate-memories` and `cogmo backfill` are removed.** Both rewrote a user's whole memory bank and could turn an observation into a fact without its class.

**Hindsight 1.3.3 is now the oldest version accepted.** Earlier ones merge facts whose labels only overlap. Upgrade Hindsight first.
