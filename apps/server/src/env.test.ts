import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodingClaudeModelSchema,
  ConnectorLeaseSecondsSchema,
  ModelCatalogUrlSchema,
  ServiceAddressSchema,
  ServiceUrlSchema,
} from "./env.js";

/** `env.ts` evaluated afresh under `vars`, and what `createEnv` reports to `console.error`. */
function loadEnv(vars: Record<string, string>) {
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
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
    const { env } = await loadEnv({ SANDBOX_RUNTIME: "runc" }).loaded;

    expect(env.SANDBOX_RUNTIME).toBe("runc");
  });

  it("refuses sysbox", async () => {
    const { loaded, reported } = loadEnv({ SANDBOX_RUNTIME: "sysbox" });

    await expect(loaded).rejects.toThrow();
    expect(JSON.stringify(reported.mock.calls)).toContain("SANDBOX_RUNTIME");
  });
});

describe("USER_TIMEZONE", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("accepts an IANA name", async () => {
    const { env } = await loadEnv({ USER_TIMEZONE: "Europe/London" }).loaded;

    expect(env.USER_TIMEZONE).toBe("Europe/London");
  });

  it("refuses a name that is no time zone", async () => {
    const { loaded, reported } = loadEnv({ USER_TIMEZONE: "Nowhere/Bad" });

    await expect(loaded).rejects.toThrow();
    expect(JSON.stringify(reported.mock.calls)).toContain("USER_TIMEZONE");
  });
});

describe("COGMO_SKILLS_EGRESS_DIR", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("is unset by default, and takes an absolute path", async () => {
    expect((await loadEnv({}).loaded).env.COGMO_SKILLS_EGRESS_DIR).toBeUndefined();
    const { env } = await loadEnv({ COGMO_SKILLS_EGRESS_DIR: "/run/cogmo/egress" }).loaded;

    expect(env.COGMO_SKILLS_EGRESS_DIR).toBe("/run/cogmo/egress");
  });

  it.each(["egress", `/${"d".repeat(100)}`])("refuses %s", async (path) => {
    const { loaded, reported } = loadEnv({ COGMO_SKILLS_EGRESS_DIR: path });

    await expect(loaded).rejects.toThrow();
    expect(JSON.stringify(reported.mock.calls)).toContain("COGMO_SKILLS_EGRESS_DIR");
  });
});

describe("leftover INNGEST_* settings", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("load whatever they hold, a key file that is gone included", async () => {
    const { env } = await loadEnv({
      INNGEST_BASE_URL: "not a url",
      INNGEST_MODE: "neither",
      INNGEST_EVENT_KEY_FILE: "/nonexistent/event-key",
      INNGEST_SIGNING_KEY_FILE: "/nonexistent/signing-key",
    }).loaded;

    expect(Object.keys(env).filter((name) => name.startsWith("INNGEST_"))).toEqual([]);
  });
});

describe("SANDBOX_BACKEND", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("accepts local-docker", async () => {
    const { env } = await loadEnv({ SANDBOX_BACKEND: "local-docker" }).loaded;

    expect(env.SANDBOX_BACKEND).toBe("local-docker");
  });

  it("refuses daytona, naming the configurations that run", async () => {
    const { loaded, reported } = loadEnv({ SANDBOX_BACKEND: "daytona" });

    await expect(loaded).rejects.toThrow();
    const issues = JSON.stringify(reported.mock.calls);
    expect(issues).toContain("SANDBOX_BACKEND");
    expect(issues).toContain("SANDBOX_BACKEND=local-docker");
    expect(issues).toContain("SANDBOX_RUNTIME unset");
  });
});

describe("the busy policy", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("queues by default", async () => {
    const { env } = await loadEnv({}).loaded;

    expect(env.TURN_BUSY_POLICY).toBe("queue");
  });

  it("accepts interrupt", async () => {
    const { env } = await loadEnv({ TURN_BUSY_POLICY: "interrupt" }).loaded;

    expect(env.TURN_BUSY_POLICY).toBe("interrupt");
  });

  it.each([
    ["debounce", "debounce needs nothing set"],
    ["flush", "flush needs nothing set"],
    ["await_input", "await_input is no longer supported"],
  ])("refuses DEBOUNCE_RESUME_POLICY=%s, naming its replacement", async (value, outcome) => {
    const { loaded, reported } = loadEnv({ DEBOUNCE_RESUME_POLICY: value });

    await expect(loaded).rejects.toThrow();
    expect(JSON.stringify(reported.mock.calls)).toContain(outcome);
  });

  it("boots with DEBOUNCE_RESUME_POLICY set empty, which carries no policy", async () => {
    const { env } = await loadEnv({ DEBOUNCE_RESUME_POLICY: "" }).loaded;

    expect(env.DEBOUNCE_RESUME_POLICY).toBeUndefined();
    expect(env.TURN_BUSY_POLICY).toBe("queue");
  });
});

describe("ServiceUrlSchema", () => {
  it.each([
    "http://hindsight:8888",
    "https://gateway.internal/hindsight/",
    "http://hindsight:8888/?tenant=a",
  ])("accepts %s", (value) => {
    expect(ServiceUrlSchema.safeParse(value).success).toBe(true);
  });

  it.each(["http://operator:s3cret@hindsight:8888", "http://operator@hindsight:8888"])(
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

describe("CodingClaudeModelSchema", () => {
  it.each(["opus", "sonnet", "opus[1m]", "claude-opus-5-6", "claude-haiku-5-5"])(
    "accepts %s",
    (value) => {
      expect(CodingClaudeModelSchema.safeParse(value).success).toBe(true);
    },
  );

  it.each(["default", "inherit", "opusplan", "haiku"])(
    "refuses %s, which the CLI would silently ignore",
    (value) => {
      expect(CodingClaudeModelSchema.safeParse(value).success).toBe(false);
    },
  );

  it.each(["", "opus --verbose"])("refuses %j, which is no model name", (value) => {
    expect(CodingClaudeModelSchema.safeParse(value).success).toBe(false);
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
