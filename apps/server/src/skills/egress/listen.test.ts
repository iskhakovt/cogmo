import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EgressDirSchema, egressSocketIn, listenOnSocket } from "./listen.js";

let dir: string;
let socketPath: string;
const servers: Server[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "listen-"));
  socketPath = join(dir, "proxy.sock");
});

afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await rm(dir, { recursive: true, force: true });
});

/** A server on the socket that answers each connection with `name`. */
async function listening(name: string): Promise<Server> {
  const server = createServer((socket) => socket.end(name));
  servers.push(server);
  await listenOnSocket(server, socketPath);
  return server;
}

async function answer(): Promise<string> {
  const socket = connect(socketPath);
  let text = "";
  socket.on("data", (chunk) => {
    text += chunk.toString();
  });
  await once(socket, "close");
  return text;
}

async function closed(server: Server): Promise<void> {
  server.close();
  await once(server, "close");
}

describe("listenOnSocket", () => {
  it("replaces the socket a killed process left", async () => {
    const crashed = spawn(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("up"))`,
    ]);
    await once(crashed.stdout, "data");
    crashed.kill("SIGKILL");
    await once(crashed, "exit");
    expect(await readdir(dir)).toEqual(["proxy.sock"]);

    await listening("next");
    expect(await answer()).toBe("next");
  });

  it("leaves its successor's socket when it closes late", async () => {
    const first = await listening("first");
    await listening("second");
    await closed(first);

    expect(await answer()).toBe("second");
  });

  it("removes the names a crash left bound, and nothing else", async () => {
    const others = ["proxy.sock.0123456", "proxy.sock.012345678", "proxy.sockx01234567", "notes"];
    for (const name of ["proxy.sock.01234567", ...others]) await writeFile(join(dir, name), "");
    await listening("up");

    expect((await readdir(dir)).sort()).toEqual([...others, "proxy.sock"].sort());
  });

  it("unlinks the name it bound when it cannot take the socket's place", async () => {
    await mkdir(socketPath);
    const server = createServer();
    await expect(listenOnSocket(server, socketPath)).rejects.toMatchObject({ code: "EISDIR" });

    expect(server.listening).toBe(false);
    await expect.poll(() => readdir(dir)).toEqual(["proxy.sock"]);
  });
});

describe("egressSocketIn", () => {
  it("creates a directory of this user's alone", async () => {
    const made = join(dir, "a", "egress");

    expect(await egressSocketIn(made)).toBe(join(made, "proxy.sock"));
    expect((await stat(made)).mode & 0o777).toBe(0o700);
  });

  it("takes one that is there already", async () => {
    expect(await egressSocketIn(`${dir}/`)).toBe(socketPath);
  });

  it.each([0o750, 0o701, 0o777])("refuses a mode with group or other bits: %i", async (mode) => {
    await chmod(dir, mode);

    await expect(egressSocketIn(dir)).rejects.toThrow(`has mode ${mode.toString(8)}, not 700`);
  });

  it("refuses a link to one", async () => {
    const link = join(dir, "link");
    await symlink(await mkdtemp(join(dir, "to-")), link);

    await expect(egressSocketIn(link)).rejects.toThrow("not a directory of its own");
  });
});

describe("EgressDirSchema", () => {
  it.each(["egress", "./egress", ""])("refuses %j, which is not absolute", (path) => {
    expect(EgressDirSchema.safeParse(path).error?.issues[0]?.message).toContain("absolute");
  });

  it("takes the longest directory whose sockets have an address, and no longer one", async () => {
    const longest = `/${"d".repeat(82)}`;

    expect(EgressDirSchema.safeParse(longest).success).toBe(true);
    expect(`${longest}/proxy.sock.01234567`).toHaveLength(103);
    // In bytes, not characters.
    for (const path of [`${longest}d`, `/${"é".repeat(42)}`]) {
      expect(EgressDirSchema.safeParse(path).error?.issues[0]?.message).toContain("83 bytes");
    }
  });
});
