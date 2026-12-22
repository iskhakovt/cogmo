import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import type { Server } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { assertOwnPrivateDir } from "../private-dir.js";

/** Binds `server` to a free port on 127.0.0.1, and returns the port. */
export async function listenOnLoopback(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  return address.port;
}

const SOCKET_NAME = "proxy.sock";
/** Added to the socket's name while it is bound. */
const BINDING_SUFFIX_BYTES = 4;
const BINDING_SUFFIX = /^\.[0-9a-f]{8}$/;

/** What a Unix address holds: 104 bytes on macOS and 108 on Linux, its terminator included. */
const MAX_ADDRESS_BYTES = 104 - 1;
const LONGEST_NAME_BYTES = `/${SOCKET_NAME}.`.length + 2 * BINDING_SUFFIX_BYTES;

/** `COGMO_SKILLS_EGRESS_DIR`: where the proxy's socket is, as every process that uses it names it. */
export const EgressDirSchema = z
  .string()
  .refine(isAbsolute, "must be an absolute path")
  .refine(
    (dir) => Buffer.byteLength(dir) + LONGEST_NAME_BYTES <= MAX_ADDRESS_BYTES,
    `must be at most ${MAX_ADDRESS_BYTES - LONGEST_NAME_BYTES} bytes long, for a socket in it to have an address`,
  );

/**
 * The proxy's socket in `dir`, which is created when missing. Throws unless
 * the directory is this user's alone: in one that others can write, a client
 * could connect to a socket of theirs.
 */
export async function egressSocketIn(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertOwnPrivateDir(dir);
  return join(dir, SOCKET_NAME);
}

/**
 * Binds `server` to `socketPath`, in place of any socket there. It is bound
 * under a name of its own and then renamed:
 *
 * - a crash leaves its socket's file, over which a bind fails and a rename
 *   does not;
 * - a server that closes unlinks the name it was bound under, so one that
 *   closes late leaves its successor's socket alone.
 *
 * Only the holder of the proxy lock calls this, so a bound name still there is
 * a crash's, and is removed. The one exception is an earlier holder that has
 * not noticed yet that it lost the lock. Its rename fails if its name was
 * removed, and with it a start that must not succeed; one that binds later
 * takes the socket's place until it finds the lock gone.
 */
export async function listenOnSocket(server: Server, socketPath: string): Promise<void> {
  const dir = dirname(socketPath);
  const name = basename(socketPath);
  const left = (await readdir(dir)).filter(
    (entry) => entry.startsWith(name) && BINDING_SUFFIX.test(entry.slice(name.length)),
  );
  await Promise.all(left.map((entry) => rm(join(dir, entry), { force: true })));

  const bound = `${socketPath}.${randomBytes(BINDING_SUFFIX_BYTES).toString("hex")}`;
  server.listen(bound);
  await once(server, "listening");
  try {
    await rename(bound, socketPath);
  } catch (e) {
    server.close();
    throw e;
  }
}
