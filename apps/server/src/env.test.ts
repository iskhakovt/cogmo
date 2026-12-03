import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorLeaseSecondsSchema, ModelCatalogUrlSchema, ServiceUrlSchema } from "./env.js";

describe("SANDBOX_RUNTIME", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** The issues `createEnv` reports when `env.ts` is evaluated afresh under `value`. */
  async function parseIssues(value: string): Promise<string> {
    vi.stubEnv("SANDBOX_RUNTIME", value);
    vi.resetModules();
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await import("./env.js");
    } catch {
      // `createEnv` throws after reporting the issues to `console.error`.
    }
    return JSON.stringify(reported.mock.calls);
  }

  it("accepts runc", async () => {
    expect(await parseIssues("runc")).not.toContain("SANDBOX_RUNTIME");
  });

  it("refuses sysbox", async () => {
    expect(await parseIssues("sysbox")).toContain("SANDBOX_RUNTIME");
  });
});

describe("ServiceUrlSchema", () => {
  it.each([
    "http://hindsight:8888",
    "https://gateway.internal/hindsight/",
    "http://inngest:8288/?tenant=a",
  ])("accepts %s", (value) => {
    expect(ServiceUrlSchema.safeParse(value).success).toBe(true);
  });

  it.each(["http://operator:s3cret@hindsight:8888", "http://operator@inngest:8288"])(
    "rejects %s without echoing it in the issue",
    (value) => {
      const result = ServiceUrlSchema.safeParse(value);

      expect(result.success).toBe(false);
      const issues = JSON.stringify(result.error?.issues);
      expect(issues).toMatch(/must not embed credentials/);
      expect(issues).not.toContain("s3cret");
      expect(issues).not.toContain("operator");
    },
  );

  it("still rejects a value that isn't a URL", () => {
    expect(ServiceUrlSchema.safeParse("not a url").success).toBe(false);
  });
});

describe("ModelCatalogUrlSchema", () => {
  it.each(["off", "https://mirror.test/models.json", "http://10.0.0.5:8080/models.json"])(
    "accepts %s",
    (value) => {
      expect(ModelCatalogUrlSchema.safeParse(value).success).toBe(true);
    },
  );

  it.each([
    ["a file URL, which fetch can't read", "file:///data/models.json"],
    ["embedded credentials", "https://user:token@mirror.test/models.json"],
    ["something that isn't a URL", "not a url"],
  ])("rejects %s", (_label, value) => {
    expect(ModelCatalogUrlSchema.safeParse(value).success).toBe(false);
  });
});

describe("ConnectorLeaseSecondsSchema", () => {
  it("accepts the longest lease a timer can hold", () => {
    expect(ConnectorLeaseSecondsSchema.safeParse("2147483").success).toBe(true);
  });

  it("rejects a lease past it, which a timer would fire at once", () => {
    expect(ConnectorLeaseSecondsSchema.safeParse("2147484").success).toBe(false);
  });
});
