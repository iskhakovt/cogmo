import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAIN_SLICE_BYTES, writeRawAndDrain } from "./http-io.js";

/** A socket whose peer never reads, so a write to it never flushes. */
function unreadSocket(): Duplex {
  return new Duplex({
    read() {},
    write(_chunk, _encoding, _callback) {},
  });
}

/** A socket whose peer reads each write once `afterMs` has passed. */
function readingSocket(afterMs: number): Duplex {
  return new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      setTimeout(callback, afterMs);
    },
  });
}

describe("writeRawAndDrain", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes a connection whose client has read none of the answer for 5 s", async () => {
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

  it("relays an answer its client reads within 5 s, then closes 500 ms after the flush with no timer left", async () => {
    const socket = readingSocket(4_900);
    writeRawAndDrain(socket, Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n"));

    await vi.advanceTimersByTimeAsync(4_900);
    expect(socket.writableFinished).toBe(true);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing on a connection already closed", () => {
    const socket = unreadSocket();
    socket.destroy();
    writeRawAndDrain(socket, Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a connection whose client is still reading the answer", async () => {
    const socket = readingSocket(4_000);
    writeRawAndDrain(socket, Buffer.alloc(3 * DRAIN_SLICE_BYTES, "x"));

    await vi.advanceTimersByTimeAsync(11_999);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.writableFinished).toBe(true);
    expect(socket.destroyed).toBe(false);
  });

  it("closes a connection still being read 60 s after the write", async () => {
    const socket = readingSocket(4_900);
    writeRawAndDrain(socket, Buffer.alloc(13 * DRAIN_SLICE_BYTES, "x"));

    await vi.advanceTimersByTimeAsync(59_999);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
  });

  it("keeps a connection whose client is still sending, then closes it at once when the client has ended its side", async () => {
    const socket = unreadSocket();
    writeRawAndDrain(socket, Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n"));

    await vi.advanceTimersByTimeAsync(4_000);
    socket.push("more of the client's body");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.destroyed).toBe(true);
  });

  it("closes the connection as soon as the answer is flushed when the client has ended its side", async () => {
    const socket = readingSocket(1_000);
    writeRawAndDrain(socket, Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n"));
    socket.push(null);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
