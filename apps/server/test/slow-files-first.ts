import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * The integration files that take longest on CI, slowest first. With no timing
 * cache Vitest starts the largest files first, and some of these are small:
 * one started last runs alone while the other workers idle.
 */
const SLOW_FILES: ReadonlyArray<string> = [
  "src/agent/handle-message/heartbeat-gap.integration.test.ts",
  "src/agent/cutover/rebuild.integration.test.ts",
  "src/agent/pipeline/stage-runner.integration.test.ts",
  "src/agent/handle-message.integration.test.ts",
  "src/test/turn-faults.integration.test.ts",
  "src/agent/coding/hand-on-retries.integration.test.ts",
  "src/temporal/stalled-workflows.integration.test.ts",
];

function startRank(file: TestSpecification): number {
  const index = SLOW_FILES.findIndex((slow) => file.moduleId.endsWith(`/${slow}`));
  return index === -1 ? SLOW_FILES.length : index;
}

/** Vitest's own order, with `SLOW_FILES` moved to the front of their project's group. */
export class SlowFilesFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const group = (file: TestSpecification) => file.project.config.sequence.groupOrder;
    return (await super.sort(files)).sort(
      (a, b) => group(a) - group(b) || startRank(a) - startRank(b),
    );
  }
}
