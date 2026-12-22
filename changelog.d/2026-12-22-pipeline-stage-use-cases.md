A pipeline run records where it stands within its stage: nothing opened, parked at a gate, its turn running, or its turn completed with the artifact still owed. The steps an agentic stage takes on Temporal are in place, and a stage's run ends in the same transaction as its turn. The Inngest stage runner still runs stages.

A stage's JSON result that holds a null character, or nests more than 1,000 levels deep, is sent back for its one correction and then fails the run as `artifact_invalid`.
