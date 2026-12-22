import { lstat } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * Throw unless `dir` is one this user can trust: a real directory, not a
 * link, owned by this uid and closed to everyone else (`0o700`). In any other,
 * someone else can have put what this process is about to use. A fatal setup
 * check.
 */
export async function assertOwnPrivateDir(dir: string): Promise<void> {
  const refuse = (reason: string) => new Error(`refusing the directory ${dir}: ${reason}`);
  // Without a trailing slash, which would follow a link.
  const stats = await lstat(resolve(dir));
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw refuse("it is not a directory of its own");
  }
  if (stats.uid !== process.getuid?.()) {
    throw refuse(`it is owned by uid ${stats.uid}, not this process's`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    throw refuse(`it has mode ${(stats.mode & 0o777).toString(8)}, not 700`);
  }
}
