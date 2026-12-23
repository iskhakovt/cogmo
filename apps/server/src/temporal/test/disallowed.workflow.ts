import { readFileSync } from "node:fs";

/** Reads the disk, which the workflow sandbox refuses: the bundle test's negative control. */
export async function readsDiskWorkflow(): Promise<string> {
  return readFileSync("/etc/hostname", "utf8");
}
