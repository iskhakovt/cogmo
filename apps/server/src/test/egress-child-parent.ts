import {
  bundleEgressChild,
  EgressCalls,
  forkEgressChild,
  runOnEgressChild,
} from "../skills/egress/child-host.js";
import { everyLimits } from "./egress-limits.js";

/**
 * A stand-in for `cogmo serve` that `child-host.test.ts` kills: it runs the
 * proxy's process on the socket and with the CA its arguments name, and prints
 * that process's pid once it listens.
 */
const [entrySource, socketPath, key, cert] = process.argv.slice(2);
if (!entrySource || !socketPath || !key || !cert) throw new Error("usage: entry socket key cert");

const child = await forkEgressChild(await bundleEgressChild(entrySource), socketPath);
await runOnEgressChild(child, {
  socketPath,
  ca: { key, cert },
  credentialKey: new Uint8Array(32),
  secrets: async () => new Map(),
  gate: { connections: 10, connectionsPerCredential: 5, unauthenticatedMs: 5_000 },
  tunnel: {
    limits: everyLimits({ responseBytes: 1_000, connectionMs: 1_000 }),
    dnsTimeoutMs: 1_000,
    connectTimeoutMs: 1_000,
  },
  audit: {
    begin: async () => "row",
    complete: async () => undefined,
    refused: async () => undefined,
    shadowed: async () => undefined,
  },
  admit: async () => ({ kind: "missing" }),
  calls: new EgressCalls(10),
  timing: { startMs: 20_000, callMs: 1_000, stopMs: 1_000 },
  signal: new AbortController().signal,
});
process.stdout.write(`${child.pid}\n`);
