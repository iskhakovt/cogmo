import { runEgressChild } from "./child.js";
import { startEgressProxy } from "./proxy.js";

/** The entry `cogmo serve` forks as the egress proxy's process (`child-host.ts`). */
runEgressChild(startEgressProxy);
