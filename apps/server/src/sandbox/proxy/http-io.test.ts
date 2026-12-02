import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeRawAndDrain } from "./http-io.js";

/** A socket whose peer never reads, so a write to it never flushes. */
function unreadSocket(): Duplex {
  return new Duplex({
    read() {},
    write(_chunk, _encoding, _callback) {},
  });
}

describe("writeRawAndDrain", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes a connection whose client never reads the answer 5 s after the write", async () => {
    const socket = unreadSocket();
    writeRawAndDrain(socket, Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n"));

    await vi.advanceTimersByTimeAsync(4_999);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
  });

  it("leaves no timer behind when the connection closes before the answer is flushed", async () => {
    const socket = unreadSocket();
    writeRawAndDrain(socket, Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n"));

    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
