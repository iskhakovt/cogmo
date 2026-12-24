import { err, ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { onFreePort } from "./free-port.js";

const taken = (port: number) => err({ kind: "port_taken" as const, output: `lost ${port}` });

describe("onFreePort", () => {
  it("starts again when the port was taken, and returns what started", async () => {
    const ports: number[] = [];

    const started = await onFreePort(async (port) => {
      ports.push(port);
      return ports.length === 1 ? taken(port) : ok(`on ${port}`);
    });

    expect(ports).toHaveLength(2);
    expect(started).toBe(`on ${ports[1]}`);
  });

  it("gives up after three taken ports, with what each start said", async () => {
    const ports: number[] = [];

    const failed = await onFreePort(async (port) => {
      ports.push(port);
      return taken(port);
    }).catch((error: unknown) => String(error));

    expect(ports).toHaveLength(3);
    for (const port of ports) expect(failed).toContain(`lost ${port}`);
  });

  it("does not start again after any other failure", async () => {
    let starts = 0;

    await expect(
      onFreePort(async () => {
        starts++;
        throw new Error("no database");
      }),
    ).rejects.toThrow("no database");

    expect(starts).toBe(1);
  });
});
