import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectorLeaseSecondsSchema,
  ModelCatalogUrlSchema,
  ServiceAddressSchema,
  ServiceUrlSchema,
} from "./env.js";

/** `env.ts` evaluated afresh with `name` set to `value`, and what `createEnv` reports to `console.error`. */
function loadEnv(name: string, value: string) {
  vi.stubEnv(name, value);
  vi.resetModules();
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  return { loaded: import("./env.js"), reported };
}

describe("SANDBOX_RUNTIME", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("accepts runc", async () => {
    const { env } = await loadEnv("SANDBOX_RUNTIME", "runc").loaded;

    expect(env.SANDBOX_RUNTIME).toBe("runc");
  });

  it("refuses sysbox", async () => {
    const { loaded, reported } = loadEnv("SANDBOX_RUNTIME", "sysbox");

    await expect(loaded).rejects.toThrow();
    expect(JSON.stringify(reported.mock.calls)).toContain("SANDBOX_RUNTIME");
  });
});

describe("SANDBOX_BACKEND", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("accepts local-docker", async () => {
    const { env } = await loadEnv("SANDBOX_BACKEND", "local-docker").loaded;

    expect(env.SANDBOX_BACKEND).toBe("local-docker");
  });

  it("refuses daytona, naming the configurations that run", async () => {
    const { loaded, reported } = loadEnv("SANDBOX_BACKEND", "daytona");

    await expect(loaded).rejects.toThrow();
    const issues = JSON.stringify(reported.mock.calls);
    expect(issues).toContain("SANDBOX_BACKEND");
    expect(issues).toContain("SANDBOX_BACKEND=local-docker");
    expect(issues).toContain("SANDBOX_RUNTIME unset");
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

describe("ServiceAddressSchema", () => {
  it.each(["temporal:7233", "10.0.0.5:7233", "[::1]:7233", "localhost:7233"])(
    "accepts %s",
    (value) => {
      expect(ServiceAddressSchema.safeParse(value).success).toBe(true);
    },
  );

  it.each([
    ["no port", "temporal"],
    ["a scheme", "http://temporal:7233"],
    ["a path", "temporal:7233/api"],
    ["credentials", "operator:s3cret@temporal:7233"],
    ["something that isn't an address", "not an address"],
  ])("rejects %s without echoing it in the issue", (_label, value) => {
    const result = ServiceAddressSchema.safeParse(value);

    expect(result.success).toBe(false);
    const issues = JSON.stringify(result.error?.issues);
    expect(issues).toMatch(/must be host:port/);
    expect(issues).not.toContain("s3cret");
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
