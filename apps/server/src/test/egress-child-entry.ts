import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runEgressChild } from "../skills/egress/child.js";
import { startEgressProxy } from "../skills/egress/proxy.js";

/**
 * The egress proxy's process as `child-host.test.ts` forks it: every host is
 * loopback, the upstream's certificate is the one beside the socket, and
 * looking a name up can bring the process down.
 */
runEgressChild((options) =>
  startEgressProxy({
    ...options,
    upstreamCas: [readFileSync(join(dirname(options.socketPath), "upstream.pem"), "utf8")],
    tunnel: {
      ...options.tunnel,
      isBlocked: () => false,
      resolve: async (host) => {
        if (host === "crash.test") {
          setImmediate(() => {
            throw new TypeError("planted-crash");
          });
          return new Promise(() => {});
        }
        if (host === "print.test") {
          // As the logger writes a line, which it is not.
          console.log(
            JSON.stringify({ level: 50, component: "skills.egress", msg: "planted-log" }),
          );
          console.error("planted-error");
        }
        return ["127.0.0.1"];
      },
    },
  }),
);
