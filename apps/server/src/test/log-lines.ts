import { onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createLogger, logger } from "../logger.js";

const LogLineSchema = z.record(z.string(), z.unknown());

type Level = "trace" | "debug" | "info" | "warn" | "error";

/** What `logger` and its children log at `level` until the running test ends, as written lines. */
export function captureLogLines(level: Level): () => ReadonlyArray<Record<string, unknown>> {
  const spy = vi.spyOn(logger, level).mockImplementation(() => undefined);
  onTestFinished(() => spy.mockRestore());
  return () =>
    spy.mock.calls.map((args) => {
      const written: string[] = [];
      // Rendered by the real serializers: JSON alone drops an error's message.
      const renderer = createLogger({ write: (line) => written.push(line) });
      renderer.level = "trace";
      Reflect.apply(renderer[level], renderer, args);
      return LogLineSchema.parse(JSON.parse(written.join("")));
    });
}
