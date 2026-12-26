import { describe, expect, it } from "vitest";
import { compileToolMatchers, toolPatternProblem } from "./tool-matchers.js";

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
