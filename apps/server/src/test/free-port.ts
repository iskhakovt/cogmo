import { createServer } from "node:net";
import type { Result } from "neverthrow";

/** A server ended because something else held its port; `output` is what it said. */
export interface PortTaken {
  kind: "port_taken";
  output: string;
}

const ATTEMPTS = 3;

/** A loopback port nothing listens on, until something takes it. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === "string") throw new Error("no port assigned");
  return address.port;
}

/**
 * Start a server that has to be told its port, for one that can't bind port 0
 * and report what it got. Any process may take the port before the server
 * binds it, so `start` answers `port_taken` then, and runs again on another.
 */
export async function onFreePort<T>(
  start: (port: number) => Promise<Result<T, PortTaken>>,
): Promise<T> {
  const outputs: string[] = [];
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const started = await start(await freePort());
    if (started.isOk()) return started.value;
    outputs.push(started.error.output);
  }
  throw new Error(`${ATTEMPTS} ports in a row were taken:\n${outputs.join("\n")}`);
}
