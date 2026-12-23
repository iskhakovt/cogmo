/** A fire's correction counts, summed over its turns. Pure: the Observer's workflow imports it. */

import type { ExtractionResult } from "./extract-corrections.js";

/** What a fire that applied no correction reports. */
export const NO_CORRECTIONS: Readonly<ExtractionResult> = {
  extracted: 0,
  reinforced: 0,
  contradictions: 0,
  retired: 0,
  reset: 0,
  promoted: 0,
  outOfScopeReinforcementsSkipped: 0,
  outOfScopeContradictionsSkipped: 0,
  unknownRuleReinforcementsSkipped: 0,
  consolidationNeeded: false,
};

/** Two turns' counts as one fire's; consolidation follows the later turn's count. */
export function addExtractionResults(a: ExtractionResult, b: ExtractionResult): ExtractionResult {
  return {
    extracted: a.extracted + b.extracted,
    reinforced: a.reinforced + b.reinforced,
    contradictions: a.contradictions + b.contradictions,
    retired: a.retired + b.retired,
    reset: a.reset + b.reset,
    promoted: a.promoted + b.promoted,
    outOfScopeReinforcementsSkipped:
      a.outOfScopeReinforcementsSkipped + b.outOfScopeReinforcementsSkipped,
    outOfScopeContradictionsSkipped:
      a.outOfScopeContradictionsSkipped + b.outOfScopeContradictionsSkipped,
    unknownRuleReinforcementsSkipped:
      a.unknownRuleReinforcementsSkipped + b.unknownRuleReinforcementsSkipped,
    consolidationNeeded: b.consolidationNeeded,
  };
}
