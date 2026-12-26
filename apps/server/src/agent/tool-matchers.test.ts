import { describe, expect, it } from "vitest";
import {
  compileToolMatchers,
  namesServer,
  PRIVATE_PROFILE_CLOSED_TOOLS,
  profileToolMatcher,
  type ToolSource,
  toolPatternProblem,
} from "./tool-matchers.js";

describe("toolPatternProblem", () => {
  it.each([
    "web_search",
    "mcp__{github,linear}__*",
    "mcp__{github,{linear,jira}}__*",
    "mcp__shard{1..3}__*",
    "!mcp__github__*",
    "!{web_search,fetch_url}",
    "sub?gent__[a-c]*",
  ])("finds none in %s", (pattern) => {
    expect(toolPatternProblem(pattern)).toBeNull();
  });

  it.each([
    "mcp__{github,linear__*",
    "!{web_search,fetch_url}}",
    "mcp__[a",
    "!mcp__{github}__*",
    "!{mcp__{github,linear}__*}",
    "mcp__shard{10..13}__*",
    "}a,b{",
    "!web_search,fetch_url",
    "!",
    "a".repeat(65_537),
  ])("finds one in %.30s", (pattern) => {
    expect(toolPatternProblem(pattern)).not.toBeNull();
  });
});

describe("compileToolMatchers", () => {
  it("takes an empty entry as one that matches nothing", () => {
    const match = compileToolMatchers(["", "recall"]);
    expect(match("recall")).toBe(true);
    expect(match("retain")).toBe(false);
  });

  it("reads a brace range as its members", () => {
    const match = compileToolMatchers(["mcp__shard{1..3}__*"]);
    expect(match("mcp__shard2__read")).toBe(true);
    expect(match("mcp__shard4__read")).toBe(false);
  });

  it("returns false for everything when no patterns are given", () => {
    const match = compileToolMatchers([]);
    expect(match("anything")).toBe(false);
    expect(match("mcp__github__create_pr")).toBe(false);
  });

  it("matches an exact tool name", () => {
    const match = compileToolMatchers(["recall"]);
    expect(match("recall")).toBe(true);
    expect(match("retain")).toBe(false);
  });

  it("matches a glob with a wildcard suffix", () => {
    const match = compileToolMatchers(["mcp__github__*"]);
    expect(match("mcp__github__create_pr")).toBe(true);
    expect(match("mcp__github__list_issues")).toBe(true);
    expect(match("mcp__linear__create_issue")).toBe(false);
  });

  it("matches a glob with a wildcard prefix", () => {
    const match = compileToolMatchers(["*_pr"]);
    expect(match("create_pr")).toBe(true);
    expect(match("close_pr")).toBe(true);
    expect(match("create_issue")).toBe(false);
  });

  it("supports mixing exact names and globs", () => {
    const match = compileToolMatchers(["recall", "mcp__github__*"]);
    expect(match("recall")).toBe(true);
    expect(match("mcp__github__list_issues")).toBe(true);
    expect(match("retain")).toBe(false);
  });

  it("supports brace expansion", () => {
    const match = compileToolMatchers(["mcp__{github,linear}__*"]);
    expect(match("mcp__github__list_issues")).toBe(true);
    expect(match("mcp__linear__create_issue")).toBe(true);
    expect(match("mcp__slack__post_message")).toBe(false);
  });

  it("is case-sensitive", () => {
    const match = compileToolMatchers(["mcp__github__*"]);
    expect(match("mcp__github__list_issues")).toBe(true);
    expect(match("mcp__GitHub__list_issues")).toBe(false);
  });
});

describe("namesServer", () => {
  it.each([
    ["mcp__mail__*", true],
    ["mcp__mail__read", true],
    ["mcp__mail__{read,list}", true],
    ["*", false],
    ["mcp__*", false],
    ["mcp__m*__read", false],
    ["!mcp__mail__read", false],
    ["mcp__mail_two__read", false],
  ])("reads whether %s spells the server out", (entry, named) => {
    expect(namesServer(["web_search", entry], "mail")).toBe(named);
  });
});

describe("profileToolMatcher", () => {
  const offered = (toolSet: string[]) => profileToolMatcher({ toolSet, private: true });

  it("reads a shared profile's entries as patterns, whatever the source", () => {
    const match = profileToolMatcher({ toolSet: ["*"], private: false });
    for (const source of ["cogmo", "skill", "mcp"] as const) {
      expect(match("mcp__mail__send", source)).toBe(true);
    }
    expect(match("memory_retain", "cogmo")).toBe(true);
  });

  it.each(["*", "**", "web_*", "!mcp__github__send", "mcp__*", "mcp__{mail,web}__*", "mcp__m*__*"])(
    "offers nothing in a private profile by the pattern %s",
    (entry) => {
      const match = offered([entry]);
      expect(match("web_search", "cogmo")).toBe(false);
      expect(match("mcp__mail__read", "mcp")).toBe(false);
      expect(match("digest", "skill")).toBe(false);
    },
  );

  it.each<[string, ToolSource]>([
    ["web_search", "cogmo"],
    ["subagent__writer", "cogmo"],
    ["digest", "skill"],
    ["mcp__mail__read", "mcp"],
  ])("offers %s in a private profile by its exact name", (name, source) => {
    expect(offered([name])(name, source)).toBe(true);
    expect(offered([name])(`${name}2`, source)).toBe(false);
  });

  it("offers one server's tools by a pattern that spells the server out", () => {
    const match = offered(["mcp__mail__read_*"]);
    expect(match("mcp__mail__read_thread", "mcp")).toBe(true);
    expect(match("mcp__mail__send", "mcp")).toBe(false);
    expect(match("mcp__mail_two__read_thread", "mcp")).toBe(false);
  });

  it.each([...PRIVATE_PROFILE_CLOSED_TOOLS])("never offers %s in a private profile", (name) => {
    for (const source of ["cogmo", "skill", "mcp"] as const) {
      expect(offered([name])(name, source)).toBe(false);
    }
  });

  it.each(["core_memory_read", "generate_image"])(
    "doesn't let a skill take the name of the built-in %s",
    (name) => {
      const match = offered([name]);
      expect(match(name, "cogmo")).toBe(true);
      expect(match(name, "skill")).toBe(false);
    },
  );

  it("doesn't let a skill take a server's tool or a sub-agent's name", () => {
    const match = offered(["mcp__mail__read", "mcp__mail__*", "subagent__writer"]);
    expect(match("mcp__mail__read", "skill")).toBe(false);
    expect(match("subagent__writer", "skill")).toBe(false);
  });
});
