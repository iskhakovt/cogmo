/** `MemoryOrigin` as the columns that hold one: `origin` and `profile_class`. */

import { match, P } from "ts-pattern";
import type { MemoryOrigin } from "../memory-tags.js";
import type { memoryOrigin } from "./schema.js";

export interface OriginColumns {
  origin: (typeof memoryOrigin.enumValues)[number];
  profileClass: string | null;
}

export function originColumns(origin: MemoryOrigin): OriginColumns {
  return match(origin)
    .returnType<OriginColumns>()
    .with({ kind: "class" }, ({ name }) => ({ origin: "class", profileClass: name }))
    .with({ kind: P.union("unclassed", "unknown") }, ({ kind }) => ({
      origin: kind,
      profileClass: null,
    }))
    .exhaustive();
}

export function originFrom({ origin, profileClass }: OriginColumns): MemoryOrigin {
  // A CHECK keeps a class's row with its name.
  if (origin !== "class") return { kind: origin };
  if (profileClass === null) throw new Error("an origin of a class without its name");
  return { kind: "class", name: profileClass };
}
