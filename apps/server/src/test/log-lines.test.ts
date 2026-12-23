import { expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { captureLogLines } from "./log-lines.js";

it("renders a line with the real serializers", () => {
  const lines = captureLogLines("warn");

  logger.warn({ err: new Error("text") }, "failed");

  expect(lines()).toEqual([
    expect.objectContaining({ msg: "failed", err: expect.objectContaining({ message: "text" }) }),
  ]);
});

it("leaves the logger as it was once the capturing test ends", () => {
  expect(vi.isMockFunction(logger.warn)).toBe(false);
});
