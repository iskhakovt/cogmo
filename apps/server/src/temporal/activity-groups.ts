/**
 * The worker's activities as the groups that define them. Names share one
 * namespace per worker, and a spread over two groups with one name keeps the
 * last silently, so the groups stay apart until `mergeActivityGroups`.
 */

type Activity = (...args: never[]) => Promise<unknown>;

/** Activities one `createXActivities` returns, by name. */
export type ActivityGroup = Readonly<Record<string, Activity>>;

/** `T` with every member an activity: an interface has no index signature to match `ActivityGroup`. */
type ActivitiesOf<T> = { readonly [K in keyof T]: Activity };

/** The groups as a list, each checked to hold activities only. */
export function activityGroups<T extends ReadonlyArray<object>>(
  ...groups: { [I in keyof T]: T[I] & ActivitiesOf<T[I]> }
): ActivityGroup[] {
  return groups.map((group) => Object.fromEntries(Object.entries(group)));
}

/** Every group's activities by name. Throws on a name two groups define. */
export function mergeActivityGroups(groups: ReadonlyArray<ActivityGroup>): ActivityGroup {
  const names = groups.flatMap((group) => Object.keys(group));
  const clash = new Set(names.filter((name, i) => names.indexOf(name) !== i));
  if (clash.size > 0)
    throw new Error(`activity names defined by two groups: ${[...clash].join(", ")}`);
  return Object.fromEntries(groups.flatMap((group) => Object.entries(group)));
}
