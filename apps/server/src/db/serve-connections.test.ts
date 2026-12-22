import { beforeEach, describe, expect, it, vi } from "vitest";

/** The module as a fresh process loads it: the name is the process's. */
let connections: typeof import("./serve-connections.js");

beforeEach(async () => {
  vi.resetModules();
  connections = await import("./serve-connections.js");
});

const SERVE = { application_name: "cogmo serve" };

describe("connectionTarget", () => {
  it("leaves a command's connections as DATABASE_URL has them", () => {
    const url = "postgres://db/cogmo?application_name=mine";
    expect(connections.connectionTarget(url)).toEqual({ url, connection: {} });
  });

  it.each([
    ["postgres://db/cogmo", "postgres://db/cogmo"],
    ["postgres://db/cogmo?application_name=mine", "postgres://db/cogmo"],
    [
      "postgres://u:p%40@a:1,b:2/cogmo?sslmode=require&application_name=mine&x=a%20b",
      "postgres://u:p%40@a:1,b:2/cogmo?sslmode=require&x=a%20b",
    ],
    ["postgres://db/cogmo?application%5Fname=mine", "postgres://db/cogmo"],
  ])("names serve's connections, over a name in %s", (url, kept) => {
    connections.nameServeConnections();
    expect(connections.connectionTarget(url)).toEqual({ url: kept, connection: SERVE });
  });

  it("refuses to name connections a pool may already have opened", () => {
    connections.connectionTarget("postgres://db/cogmo");
    expect(() => connections.nameServeConnections()).toThrow("before serve named it");
  });
});
