import { describe, expect, it } from "vitest";
import { manifestErrorIssues, parseManifest } from "./manifest.js";

const MIN_FIELDS = `
name: my-skill
description: A short description that is longer than ten characters.
tier: wasm
inputs:
  type: object
  properties: {}
`.trim();

function frontmatter(yaml: string, body = ""): string {
  return `---\n${yaml}\n---\n${body}`;
}

describe("parseManifest", () => {
  it("parses a minimal manifest", () => {
    const result = parseManifest(frontmatter(MIN_FIELDS, "# Body\n"));
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.manifest.name).toBe("my-skill");
    expect(result.value.manifest.tier).toBe("wasm");
    expect(result.value.manifest.triggers).toEqual(["manual"]);
    expect(result.value.manifest.effects).toEqual([]);
    expect(result.value.manifest.cost_per_call_usd).toBe(0);
    expect(result.value.body).toBe("# Body\n");
  });

  it("parses a full manifest matching the design-doc example", () => {
    const yaml = `
name: send-morning-digest
description: >-
  Send a one-paragraph summary of unread email to the morning Telegram chat.
tier: container
isolation: subinterpreter
triggers: [manual, cron]
schedule: "0 9 * * *"
inputs:
  type: object
  properties:
    since: { type: string, format: date-time }
  required: []
outputs:
  type: object
  properties:
    summary: { type: string }
effects:
  - reads_user_data
  - sends_message
secrets:
  - telegram_bot_token
  - name: gmail_oauth
    binding:
      destination: "https://gmail.googleapis.com/*"
resources:
  memory_mb: 512
  wall_clock_s: 60
  cpu_shares: 1
cost_per_call_usd: 0.001
budget:
  daily_usd: 0.50
  monthly_usd: 10.00
`.trim();
    const result = parseManifest(frontmatter(yaml));
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    const m = result.value.manifest;
    expect(m.name).toBe("send-morning-digest");
    expect(m.tier).toBe("container");
    expect(m.isolation).toBe("subinterpreter");
    expect(m.triggers).toEqual(["manual", "cron"]);
    expect(m.schedule).toBe("0 9 * * *");
    expect(m.effects).toEqual(["reads_user_data", "sends_message"]);
    expect(m.secrets).toHaveLength(2);
    expect(m.budget?.daily_usd).toBe(0.5);
  });

  it("rejects a source with no frontmatter", () => {
    const result = parseManifest("# just a markdown body\n");
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    expect(result.error.kind).toBe("missing_frontmatter");
  });

  it("rejects malformed YAML", () => {
    const result = parseManifest(frontmatter("name: my-skill\n  bad: : yaml"));
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    expect(result.error.kind).toBe("invalid_yaml");
  });

  it("rejects a name that doesn't match the regex", () => {
    const yaml = MIN_FIELDS.replace("my-skill", "Bad_Name");
    const result = parseManifest(frontmatter(yaml));
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    if (result.error.kind !== "invalid_manifest") throw new Error("expected invalid_manifest");
    expect(result.error.issues.join("|")).toContain("name");
  });

  it("rejects cron triggers without a schedule", () => {
    const yaml = `${MIN_FIELDS}\ntriggers: [cron]`;
    const result = parseManifest(frontmatter(yaml));
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    if (result.error.kind !== "invalid_manifest") throw new Error("expected invalid_manifest");
    expect(result.error.issues.some((i: string) => i.includes("schedule"))).toBe(true);
  });

  it("silently drops `isolation` when tier is wasm", () => {
    const yaml = `${MIN_FIELDS}\nisolation: subinterpreter`;
    const result = parseManifest(frontmatter(yaml));
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.manifest.isolation).toBeUndefined();
  });

  it("rejects unknown effects", () => {
    const yaml = `${MIN_FIELDS}\neffects: [reads_memory, no_such_effect]`;
    const result = parseManifest(frontmatter(yaml));
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    expect(result.error.kind).toBe("invalid_manifest");
  });

  it("rejects a description shorter than 10 chars", () => {
    const yaml = MIN_FIELDS.replace(/description: .*/, "description: short");
    const result = parseManifest(frontmatter(yaml));
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    expect(result.error.kind).toBe("invalid_manifest");
  });

  it("rejects resources.memory_mb above 2048", () => {
    const yaml = `${MIN_FIELDS}\nresources:\n  memory_mb: 4096`;
    const result = parseManifest(frontmatter(yaml));
    expect(result.isErr()).toBe(true);
  });

  it.each([
    [
      "a place without its field",
      "{destination: 'https://api.test', location: header}",
      "secrets.0.binding.header: Invalid input: expected string, received undefined",
    ],
    [
      "an unknown place",
      "{destination: 'https://api.test', location: body}",
      "secrets.0.binding.location: Invalid discriminator value. Expected 'header' | 'query' | 'path'",
    ],
    [
      "an exchange",
      "{destination: 'https://api.test', exchange: oauth_refresh}",
      "secrets.0.binding.exchange: is not supported",
    ],
  ])("says what is wrong with a binding that has %s", (_name, binding, issue) => {
    const yaml = `${MIN_FIELDS}\nsecrets:\n  - name: key\n    binding: ${binding}`;
    const error = parseManifest(frontmatter(yaml))._unsafeUnwrapErr();

    expect(manifestErrorIssues(error)).toContain(issue);
    expect(manifestErrorIssues(error)).not.toContain("secrets.0: Invalid input");
  });

  it("preserves a markdown body with --- thematic-break lines", () => {
    const body = "# Title\n\n---\n\n## Section\n\n---\n\nMore text\n";
    const result = parseManifest(frontmatter(MIN_FIELDS, body));
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.body).toBe(body);
  });

  it("rejects an empty frontmatter block", () => {
    // `---\n---\n` has zero content lines between the delimiters — the regex
    // requires at least one `\n` before the closing `---`, so this is treated
    // as missing_frontmatter. Adding a blank line between `---` lines parses
    // as null YAML and surfaces as invalid_manifest.
    const result = parseManifest("---\n\n---\n");
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    expect(["invalid_yaml", "invalid_manifest"]).toContain(result.error.kind);
  });

  it("handles CRLF line endings", () => {
    const source = `---\r\n${MIN_FIELDS.replaceAll("\n", "\r\n")}\r\n---\r\nbody\r\n`;
    const result = parseManifest(source);
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.manifest.name).toBe("my-skill");
  });

  it("rejects a frontmatter block with no closing delimiter", () => {
    const source = `---\n${MIN_FIELDS}\nbody without closing delimiter\n`;
    const result = parseManifest(source);
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    expect(result.error.kind).toBe("missing_frontmatter");
  });

  it("rejects a unicode name", () => {
    const yaml = MIN_FIELDS.replace("my-skill", "skill-名前");
    const result = parseManifest(frontmatter(yaml));
    expect(result.isErr()).toBe(true);
    if (!result.isErr()) return;
    expect(result.error.kind).toBe("invalid_manifest");
  });

  it("accepts mixed bare-string and object-form secrets", () => {
    const yaml = `${MIN_FIELDS}
secrets:
  - bare_secret
  - name: scoped_secret
    binding:
      destination: "https://api.example.com/*"`;
    const result = parseManifest(frontmatter(yaml));
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.manifest.secrets).toHaveLength(2);
  });

  it("returns an empty body when nothing follows the closing delimiter", () => {
    const result = parseManifest(frontmatter(MIN_FIELDS));
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.body).toBe("");
  });

  describe("dependencies", () => {
    it("defaults to an empty list", () => {
      const result = parseManifest(frontmatter(MIN_FIELDS));
      expect(result.isOk()).toBe(true);
      if (!result.isOk()) return;
      expect(result.value.manifest.dependencies).toEqual([]);
    });

    it("accepts strict name==version pins", () => {
      const yaml = `${MIN_FIELDS}
dependencies:
  - httpx==0.27.0
  - pydantic==2.5.3
  - google-api-python-client==2.108.0`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isOk()).toBe(true);
      if (!result.isOk()) return;
      expect(result.value.manifest.dependencies).toEqual([
        "httpx==0.27.0",
        "pydantic==2.5.3",
        "google-api-python-client==2.108.0",
      ]);
    });

    it.each([
      ["range: >=", "httpx>=0.27.0"],
      ["range: <", "httpx<1.0"],
      ["range: ~=", "httpx~=0.27"],
      ["compound range", "httpx>=0.27,<0.30"],
      ["extra", "httpx[http2]==0.27.0"],
      ["url ref", "pkg @ git+https://github.com/x/y"],
      ["path ref", "./local-pkg"],
      ["bare name", "httpx"],
      ["whitespace", " httpx==0.27.0"],
    ])("rejects %s", (_label, dep) => {
      const yaml = `${MIN_FIELDS}\ndependencies:\n  - "${dep.replace(/"/g, '\\"')}"`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isErr()).toBe(true);
      if (!result.isErr()) return;
      expect(result.error.kind).toBe("invalid_manifest");
    });

    it("accepts version forms with pre-releases and local segments", () => {
      const yaml = `${MIN_FIELDS}
dependencies:
  - alpha==1.0.0rc1
  - beta==2.0.0.post1
  - gamma==3.0+local`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isOk()).toBe(true);
      if (!result.isOk()) return;
      expect(result.value.manifest.dependencies).toHaveLength(3);
    });

    it("reads version letters case-insensitively, as PEP 440 does", () => {
      const yaml = `${MIN_FIELDS}
dependencies:
  - alpha==1.0RC1
  - beta==V2.0.POST1
  - gamma==3.0.Dev1`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isOk()).toBe(true);
      if (!result.isOk()) return;
      expect(result.value.manifest.dependencies).toEqual([
        "alpha==1.0RC1",
        "beta==V2.0.POST1",
        "gamma==3.0.Dev1",
      ]);
    });

    it("accepts PEP 440 epoch versions (e.g. project version-scheme resets)", () => {
      // Epoch syntax is `N!X.Y.Z` — used when a project changes its
      // versioning scheme and needs the new versions to sort below the
      // old ones (PyPy, pytest historical cases). Rare, but valid; the
      // manifest layer doesn't second-guess what uv resolves.
      const yaml = `${MIN_FIELDS}
dependencies:
  - reset-scheme==1!2.0.0`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isOk()).toBe(true);
      if (!result.isOk()) return;
      expect(result.value.manifest.dependencies).toEqual(["reset-scheme==1!2.0.0"]);
    });
  });

  describe("network", () => {
    it("is absent by default, which means the skill has no network", () => {
      const result = parseManifest(frontmatter(MIN_FIELDS));
      expect(result.isOk()).toBe(true);
      if (!result.isOk()) return;
      expect(result.value.manifest.network).toBeUndefined();
    });

    it("accepts hostnames, a '*.' subdomain prefix and a port", () => {
      const yaml = `${MIN_FIELDS}
network:
  allow:
    - api.example.com
    - "*.cdn.example.com"
    - 93.184.216.34
    - api.example.com:8443
    - "*.cdn.example.com:1"
    - api.example.com:65535`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isOk()).toBe(true);
      if (!result.isOk()) return;
      expect(result.value.manifest.network?.allow).toEqual([
        "api.example.com",
        "*.cdn.example.com",
        "93.184.216.34",
        "api.example.com:8443",
        "*.cdn.example.com:1",
        "api.example.com:65535",
      ]);
    });

    it("accepts a label at the 63-character boundary", () => {
      const yaml = `${MIN_FIELDS}\nnetwork:\n  allow:\n    - "${"a".repeat(63)}.example.com"`;
      expect(parseManifest(frontmatter(yaml)).isOk()).toBe(true);
    });

    it("bounds the host at 253 characters, whatever port follows", () => {
      const label = "a".repeat(63);
      const parses = (host: string) =>
        parseManifest(frontmatter(`${MIN_FIELDS}\nnetwork:\n  allow:\n    - "${host}"`)).isOk();
      const longest = `${label}.${label}.${label}.${"a".repeat(61)}`;

      expect(parses(longest)).toBe(true);
      expect(parses(`${longest}:65535`)).toBe(true);
      expect(parses(`${longest}a`)).toBe(false);
      expect(parses(`${longest}a:443`)).toBe(false);
    });

    it.each([
      ["bare wildcard", "*"],
      ["wildcard without a dot", "*example.com"],
      ["interior wildcard", "api.*.example.com"],
      ["scheme", "https://api.example.com"],
      ["port 0", "api.example.com:0"],
      ["port above 65535", "api.example.com:65536"],
      ["six-digit port", "api.example.com:100000"],
      ["port with a leading zero", "api.example.com:0443"],
      ["port that is not a number", "api.example.com:https"],
      ["empty port", "api.example.com:"],
      ["port before a path", "api.example.com:443/v1"],
      ["path", "api.example.com/v1"],
      ["single label", "localhost"],
      ["IPv6 literal", "::1"],
      ["bracketed IPv6 literal", "[::1]"],
      ["trailing dot", "api.example.com."],
      ["leading dot", ".example.com"],
      ["empty", ""],
      // DNS labels are 63 octets; a longer one parses as a hostname but
      // cannot resolve, so it belongs in the manifest error, not a request.
      ["64-character label", `${"a".repeat(64)}.example.com`],
    ])("rejects %s", (_label, host) => {
      const yaml = `${MIN_FIELDS}\nnetwork:\n  allow:\n    - "${host}"`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isErr()).toBe(true);
      if (!result.isErr()) return;
      expect(result.error.kind).toBe("invalid_manifest");
    });

    it("rejects an empty allow list, which would read as 'declared but nothing'", () => {
      const yaml = `${MIN_FIELDS}\nnetwork:\n  allow: []`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isErr()).toBe(true);
    });

    it("rejects a network block with no allow key", () => {
      const yaml = `${MIN_FIELDS}\nnetwork:\n  deny:\n    - api.example.com`;
      const result = parseManifest(frontmatter(yaml));
      expect(result.isErr()).toBe(true);
    });
  });
});
