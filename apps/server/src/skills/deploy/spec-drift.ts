import * as R from "remeda";
import { canonicalJsonAsSent } from "../../util/canonical-json.js";
import type { SkillManifest } from "../types.js";

/**
 * Where a draft's manifest differs from the one its owner approved, one
 * finding per field (design/skill-drafts.md → The spec). `inputs` and
 * `outputs` are left out: the skill's models define them.
 */
export function specDrift(approved: SkillManifest, manifest: SkillManifest): readonly string[] {
  const wanted = fields(approved);
  const found = fields(manifest);
  return R.unique([...Object.keys(wanted), ...Object.keys(found)])
    .filter((field) => wanted[field] !== found[field])
    .map((field) => {
      const want = wanted[field];
      return `spec_drift: ${field}: SKILL.md must ${want === undefined ? "leave it out" : `have ${want}`}, as the approved spec does`;
    });
}

/** Each set field as canonical JSON, so key order is no difference. */
function fields(manifest: SkillManifest): Record<string, string> {
  return R.pipe(
    R.omit(manifest, ["inputs", "outputs"]),
    R.pickBy(R.isDefined),
    R.mapValues((value) => canonicalJsonAsSent(value)),
  );
}
