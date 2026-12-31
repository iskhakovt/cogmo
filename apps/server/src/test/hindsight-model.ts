/**
 * The two Hindsight behaviours memory isolation rests on, as pure functions:
 * the tags an observation gets, and the rows a tag filter lets through. After
 * Hindsight 1.4.1's `_resolve_obs_tags_list` (consolidation/consolidator.py)
 * and `_match_group` (search/tags.py);
 * `memory-isolation.integration.test.ts` compares it with a real server.
 */

import type { TagGroup, TagGroupLeaf, TagsMatch } from "../memory/provider.js";

/**
 * The tag sets of the observations a retained fact is consolidated into.
 * `scopes` is the wire value, so a mode the provider's type rules out is still
 * modelled.
 */
export function observationTags(
  tags: ReadonlyArray<string>,
  scopes: string | undefined,
): ReadonlyArray<ReadonlyArray<string>> {
  // `combined` is Hindsight's default.
  if (scopes === undefined || scopes === "combined") return [tags];
  if (scopes === "per_tag") return tags.length === 0 ? [tags] : tags.map((t) => [t]);
  throw new Error(`observation scopes ${scopes} are not modelled`);
}

function matchesLeaf(rowTags: ReadonlyArray<string>, leaf: TagGroupLeaf): boolean {
  const match = leaf.match ?? "any_strict";
  if (rowTags.length === 0) return match === "any" || match === "all";
  const has = (tag: string) => rowTags.includes(tag);
  return match === "any" || match === "any_strict" ? leaf.tags.some(has) : leaf.tags.every(has);
}

function matchesGroup(rowTags: ReadonlyArray<string>, group: TagGroup): boolean {
  if ("and" in group) return group.and.every((g) => matchesGroup(rowTags, g));
  if ("or" in group) return group.or.some((g) => matchesGroup(rowTags, g));
  if ("not" in group) return !matchesGroup(rowTags, group.not);
  return matchesLeaf(rowTags, group);
}

/** The filter fields of a recall or a reflect. */
export interface TagFilter {
  tags?: string[];
  tagsMatch?: TagsMatch;
  tagGroups?: TagGroup[];
}

/** Whether a recall with `filter` may return a row tagged `rowTags`. */
export function passesFilter(filter: TagFilter, rowTags: ReadonlyArray<string>): boolean {
  const flat: TagGroup[] =
    filter.tags !== undefined && filter.tags.length > 0
      ? [{ tags: filter.tags, match: filter.tagsMatch ?? "any" }]
      : [];
  return [...flat, ...(filter.tagGroups ?? [])].every((g) => matchesGroup(rowTags, g));
}
