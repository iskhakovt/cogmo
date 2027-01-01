import { logger } from "../logger.js";
import type { CoreMemoryScope } from "./core-memory/scope.js";
import { type ProfileToolSet, profileToolMatcher, type ToolSource } from "./tool-matchers.js";
import { ToolRegistry, type ToolSpec } from "./tools.js";

/** Whose turn tools are resolved for. */
export interface ToolTurn {
  userId: string;
  /** The turn's profile, which a skill run records as its run-as. */
  profileId: string;
  coreMemoryScope: CoreMemoryScope;
  /** What the profile offers; an empty tool set offers nothing. */
  profile: ProfileToolSet;
}

/**
 * A source of tools: Cogmo's own, the image models, the sub-agents, the skill
 * library, the tool servers. Asked again by every activity that needs
 * handlers, so what an operator adds or removes takes effect without a restart.
 */
export interface ToolProvider {
  readonly source: ToolSource;
  /** The source's tools for the turn. The catalog applies the profile's tool set. */
  resolveTools(turn: ToolTurn): Promise<ReadonlyArray<ToolSpec>>;
}

export interface LiveToolCatalogDeps {
  /** In the order the model sees their tools; on a shared name, the earlier one wins. */
  toolProviders: ReadonlyArray<ToolProvider>;
}

/**
 * The tools the profile offers a turn, from every provider in order. Which of
 * them the turn offers the model is frozen in its `turn_inputs`.
 *
 * A name an earlier provider offers is skipped: a skill must not stand in for
 * the built-in the model trusts under that name. MCP and sub-agent tools have
 * prefixes of their own, which a skill can still take.
 */
export async function buildLiveToolCatalog(
  deps: LiveToolCatalogDeps,
  turn: ToolTurn,
): Promise<ToolRegistry> {
  const offered = profileToolMatcher(turn.profile);
  const catalog = new ToolRegistry();
  for (const provider of deps.toolProviders) {
    const { source } = provider;
    for (const spec of await provider.resolveTools(turn)) {
      if (!offered(spec.name, source)) continue;
      if (catalog.get(spec.name) !== undefined) {
        logger.warn(
          { tool: spec.name, source },
          "skipping a tool whose name an earlier source offers",
        );
        continue;
      }
      catalog.register(source === "cogmo" ? spec : { ...spec, source });
    }
  }
  return catalog;
}
