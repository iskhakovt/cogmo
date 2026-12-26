import { describe, expect, it } from "vitest";
import { compileToolMatchers, isPlainToolPattern } from "./tool-matchers.js";

describe("isPlainToolPattern", () => {
  it.each([
    "web_search",
    "mcp__home-assistant__*",
    "mcp__work__calendar.list",
    "mcp__{github,linear}__*",
    "!{web_search,fetch_url}",
    "sub?gent__*",
    "*",
  ])("takes %s", (pattern) => {
    expect(isPlainToolPattern(pattern)).toBe(true);
  });

  it.each([
    "",
    "!",
    "web_search fetch_url",
    "!web_search,fetch_url",
    "mcp__{github,linear__*",
    "!{web_search,fetch_url}}",
    "!mcp__{github}__*",
    "!{mcp__{github,linear}__*}",
    "mcp__shard{10..13}__*",
    "mcp__shard{1..3,5}__*",
    "!mcp__{shard[1,3]}__*",
    "mcp__[a",
    "!(web_search)",
    "a".repeat(65_537),
  ])("refuses %.30s", (pattern) => {
    expect(isPlainToolPattern(pattern)).toBe(false);
  });
});

describe("compileToolMatchers", () => {
  it.each(["", "a".repeat(65_537)])("takes %.5s, which can't compile, as matching nothing", (p) => {
    const match = compileToolMatchers([p, "recall"]);
    expect(match("recall")).toBe(true);
    expect(match("retain")).toBe(false);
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
