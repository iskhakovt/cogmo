import * as net from "node:net";
import { vi } from "vitest";

/**
 * The servers that start listening from now on, in order, for a test that
 * ends one behind its owner's back. `vi.restoreAllMocks()` stops recording.
 */
export function spyOnServers(): () => net.Server[] {
  const listen = vi.spyOn(net.Server.prototype, "listen");
  return () => listen.mock.contexts.filter((server) => server instanceof net.Server);
}
