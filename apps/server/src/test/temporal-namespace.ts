import { msToTs } from "@temporalio/common/lib/time";
import { logger } from "../logger.js";
import { connectTemporal, type TemporalConnection } from "../temporal/client.js";
import { until } from "../temporal/test/harness.js";
import { fileTemporal } from "./worker-temporal.js";

/** A connection to `namespace` on the shared dev server; the caller closes it. */
export function connectNamespace(namespace: string): Promise<TemporalConnection> {
  return connectTemporal({ address: fileTemporal().address, namespace, tls: null, logger });
}

/** Register `namespace` and wait until the server answers for it; the id it was given. */
export async function createNamespace(namespace: string): Promise<string> {
  const temporal = await connectNamespace(namespace);
  try {
    const { workflowService } = temporal.connection;
    await workflowService.registerNamespace({
      namespace,
      workflowExecutionRetentionPeriod: msToTs("1 day"),
    });
    await until(
      () =>
        temporal.client.workflow.count().then(
          () => true,
          () => false,
        ),
      30_000,
    );
    const id = (await workflowService.describeNamespace({ namespace })).namespaceInfo?.id;
    if (!id) throw new Error(`no id for the namespace ${namespace}`);
    return id;
  } finally {
    await temporal.close();
  }
}
