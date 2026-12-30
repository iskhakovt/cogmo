/**
 * What this deployment enforces, as the classifier reads it (design/skills-authoring.md
 * → Risk tiers without a human). Flags, never an inspection of the build, so
 * the tier follows what is enforced while the pieces ship in order.
 */
export interface SkillsCapabilities {
  /**
   * The wasm boundary is built (design/skills-runtime.md → Wasm-tier boundary): Pyodide
   * runs in a forked child with no host grants. Until then an unhardened
   * wasm skill holds the server's environment, and `auto` is capped at
   * `notify`.
   */
  wasmHardened: boolean;
  /**
   * A review panel stands in for the owner's tap (the `skills.review_panel`
   * row of `deployment_flags`). Without one, `auto` is capped at `notify`.
   */
  reviewPanel: boolean;
  /**
   * A per-child cgroup gives the wasm tier a hard memory ceiling (design/skills-runtime.md →
   * Wasm-tier boundary, layer 5). Recorded beside the tier; no rule reads it,
   * since the gap it closes costs availability, not a secret.
   */
  wasmMemoryBounded: boolean;
  /**
   * An egress listener is up (design/skills-egress.md → Egress proxy → Listener
   * state). Recorded beside the tier; no rule reads it until the review panel.
   */
  egressListener: boolean;
  /**
   * The egress proxy fills in bound secrets, so a skill holds placeholders
   * for them (design/skills-egress.md → Egress proxy → Substitution). Set where the
   * deployment has the proxy; without it every secret is raw. Recorded beside
   * the tier; no rule reads it until the review panel.
   */
  bindingsSubstituted: boolean;
}

/**
 * The capabilities of this build, before what the database says of its
 * processes. `reviewPanel` becomes a `deployment_flags`
 * read once the review stage ships.
 */
export const BUILD_CAPABILITIES: Readonly<SkillsCapabilities> = Object.freeze({
  wasmHardened: true,
  reviewPanel: false,
  // The per-child cgroup needs the delegation sandbox.md defers.
  wasmMemoryBounded: false,
  egressListener: false,
  bindingsSubstituted: false,
});
