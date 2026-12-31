import { describe, expect, it } from "vitest";
import type { ConversationSummary, Profile } from "../../../agent/store/index.js";
import type { ConversationStatusSummary } from "../../transport.js";
import {
  formatScope,
  renderConversationStatus,
  renderModelList,
  renderProfileList,
  renderSessionsList,
} from "./sessions-ux.js";

function mkSummary(overrides: Partial<ConversationSummary> & { id: string }): ConversationSummary {
  return {
    profileName: "assistant",
    alias: null,
    lastMessagePreview: "hi there",
    lastMessageAt: new Date("2026-04-16T12:00:00Z"),
    ...overrides,
  };
}

function mkProfile(overrides: Partial<Profile> & { id: string; name: string }): Profile {
  return {
    userId: null,
    basePrompt: "",
    model: "claude-sonnet-4-6",
    summarizationModel: null,
    extractionModel: null,
    autoRecall: "heuristic",
    voiceMode: "auto",
    toolSet: [],
    memoryScope: null,
    profileClass: null,
    streamChunkChars: 4000,
    streamEdits: true,
    codingAutoapproveMode: "off",
    private: false,
    ...overrides,
  };
}

describe("renderSessionsList", () => {
  it("returns keyboard with one button per conversation when below threshold", () => {
    const list = [
      mkSummary({ id: "c1", alias: "work" }),
      mkSummary({ id: "c2", lastMessagePreview: "grocery plan for Saturday" }),
    ];
    const rendered = renderSessionsList(list);
    expect(rendered.buttons).toBeDefined();
    expect(rendered.buttons).toHaveLength(2);
    expect(rendered.buttons?.[0]?.text).toBe("work");
    expect(rendered.buttons?.[0]?.callbackData).toBe("resume:work");
    expect(rendered.buttons?.[1]?.callbackData).toBe("resume:c2");
  });

  it("falls back to numbered text list when above threshold", () => {
    const list = Array.from({ length: 12 }, (_, i) =>
      mkSummary({ id: `c${i + 1}`, alias: `a${i + 1}` }),
    );
    const rendered = renderSessionsList(list);
    expect(rendered.buttons).toBeUndefined();
    // 12 lines
    expect(rendered.text.split("\n")).toHaveLength(12);
    expect(rendered.text).toContain("1. a1 — /resume a1");
    expect(rendered.text).toContain("12. a12 — /resume a12");
  });

  it("marks the current conversation with (current) in text mode", () => {
    const list = Array.from({ length: 12 }, (_, i) =>
      mkSummary({ id: `c${i + 1}`, alias: `a${i + 1}` }),
    );
    const rendered = renderSessionsList(list, { currentConversationId: "c3" });
    expect(rendered.text).toContain("3. a3 — /resume a3 (current)");
  });

  it("marks the current conversation inline in keyboard mode", () => {
    const list = [mkSummary({ id: "c1", alias: "work" }), mkSummary({ id: "c2", alias: "home" })];
    const rendered = renderSessionsList(list, { currentConversationId: "c2" });
    expect(rendered.buttons?.[1]?.text).toContain("← current");
  });

  it("honors a custom threshold", () => {
    const list = [mkSummary({ id: "c1" }), mkSummary({ id: "c2" })];
    const rendered = renderSessionsList(list, { threshold: 1 });
    expect(rendered.buttons).toBeUndefined();
  });

  it("returns empty-state message when list is empty", () => {
    expect(renderSessionsList([]).text).toContain("No other conversations");
  });
});

describe("renderProfileList", () => {
  it("shows scope + model + current marker", () => {
    const profiles = [
      mkProfile({ id: "p1", name: "assistant", userId: null }),
      mkProfile({ id: "p2", name: "coder", userId: "u1" }),
    ];
    const rendered = renderProfileList(profiles, { currentProfileId: "p2" });
    expect(rendered.text).toContain("• assistant (org, claude-sonnet-4-6)");
    expect(rendered.text).toContain("• coder (you, claude-sonnet-4-6) ← current");
  });

  it("annotates profiles with a memoryScope set; unscoped profiles render unchanged", () => {
    const profiles = [
      mkProfile({ id: "p1", name: "open", userId: "u1" }),
      mkProfile({
        id: "p2",
        name: "work",
        userId: "u1",
        memoryScope: { compartments: ["work", "technical"], trust: ["first-party"] },
      }),
    ];
    const rendered = renderProfileList(profiles);
    expect(rendered.text).toContain("• open (you, claude-sonnet-4-6)");
    // No annotation when scope is null.
    expect(rendered.text).not.toMatch(/open .*\[scope:/);
    // Inline annotation when scope is set.
    // Reuses the canonical `formatScope` so the list view never drifts
    // from the show-reply view.
    expect(rendered.text).toContain(
      "• work (you, claude-sonnet-4-6) [compartments: work, technical / trust: first-party]",
    );
  });

  it("annotates profiles with a profileClass set; unclassed render unchanged", () => {
    const profiles = [
      mkProfile({ id: "p1", name: "assistant", userId: "u1" }),
      mkProfile({ id: "p2", name: "intimate", userId: "u1", profileClass: "intimate" }),
    ];
    const rendered = renderProfileList(profiles);
    expect(rendered.text).toContain("• assistant (you, claude-sonnet-4-6)");
    expect(rendered.text).not.toMatch(/assistant.*\[class=/);
    expect(rendered.text).toContain("• intimate (you, claude-sonnet-4-6) [class=intimate]");
  });

  it("renders classes in formatScope when scope.profileClasses is set", () => {
    const profiles = [
      mkProfile({
        id: "p1",
        name: "isolated",
        userId: "u1",
        memoryScope: {
          compartments: ["personal"],
          trust: ["first-party"],
          profileClasses: ["intimate"],
        },
      }),
    ];
    const rendered = renderProfileList(profiles);
    expect(rendered.text).toContain(
      "[compartments: personal / trust: first-party / classes: intimate]",
    );
  });

  it("handles empty list", () => {
    expect(renderProfileList([]).text).toContain("No profiles");
  });

  it("annotates profileClass with `!` when the class is restricted", () => {
    const profiles = [
      mkProfile({ id: "p1", name: "assistant", userId: "u1", profileClass: "general" }),
      mkProfile({ id: "p2", name: "private", userId: "u1", profileClass: "intimate" }),
    ];
    const rendered = renderProfileList(profiles, {
      restrictedClasses: new Set(["intimate"]),
    });
    expect(rendered.text).toContain("[class=general]");
    expect(rendered.text).toContain("[class=intimate!]");
    // Marker must come with a legend so the `!` isn't unexplained — even
    // when no formatScope-rendered scope contributes its own legend.
    expect(rendered.text).toContain("(! = restricted)");
  });

  it("appends a class-level legend even when no profile has a memory scope set", () => {
    // formatScope is the usual source of the legend, but it's only
    // invoked when memoryScope is non-null. A profile carrying a
    // restricted profileClass with null scope must still get a legend.
    const profiles = [
      mkProfile({
        id: "p1",
        name: "private",
        userId: "u1",
        memoryScope: null,
        profileClass: "intimate",
      }),
    ];
    const rendered = renderProfileList(profiles, {
      restrictedClasses: new Set(["intimate"]),
    });
    expect(rendered.text).toContain("[class=intimate!]");
    expect(rendered.text).toContain("(! = restricted)");
  });

  it("omits the legend when no restricted class marker fires", () => {
    const profiles = [
      mkProfile({ id: "p1", name: "assistant", userId: "u1", profileClass: "general" }),
    ];
    const rendered = renderProfileList(profiles, {
      restrictedClasses: new Set(["intimate"]),
    });
    expect(rendered.text).not.toContain("(! = restricted");
  });

  it("propagates restrictedClasses into formatScope so scope.profileClasses are marked", () => {
    const profiles = [
      mkProfile({
        id: "p1",
        name: "isolated",
        userId: "u1",
        memoryScope: {
          compartments: ["personal"],
          trust: ["first-party"],
          profileClasses: ["intimate"],
        },
      }),
    ];
    const rendered = renderProfileList(profiles, {
      restrictedClasses: new Set(["intimate"]),
    });
    expect(rendered.text).toContain("classes: intimate!");
    expect(rendered.text).toContain("(! = restricted)");
  });
});

describe("renderConversationStatus", () => {
  function mkStatus(overrides: Partial<ConversationStatusSummary> = {}): ConversationStatusSummary {
    return {
      conversationId: "11111111-2222-3333-4444-aaaaaaaabbbb",
      alias: "work",
      cooldownState: null,
      createdAt: new Date("2026-04-16T10:00:00Z"),
      lastMessageAt: new Date("2026-04-16T11:30:00Z"),
      messageCount: 7,
      profile: {
        id: "p1",
        name: "main",
        model: "claude-sonnet-4-6",
        toolCount: 4,
        autoRecall: "heuristic",
        memoryScope: null,
        profileClass: null,
        voiceMode: "auto",
      },
      voiceMode: null,
      lastTurn: { inputTokens: 23_400, outputTokens: 412 },
      contextBudget: 180_000,
      steeringRulesCount: 2,
      mcp: { enabledServers: 3, approvedTools: 14, toolBudget: 25 },
      ...overrides,
    };
  }
  const NOW = new Date("2026-04-16T13:00:00Z"); // 3h after createdAt, 1h30m after last msg

  it("renders alias and includes profile, last-turn, steering, and MCP lines", () => {
    const text = renderConversationStatus(mkStatus(), { now: NOW });
    expect(text).toContain("work · status: active · age: 3h");
    expect(text).toContain("messages: 7 · idle: 1h");
  });

  it("renders cooling-down status with remaining time when within the window", () => {
    const text = renderConversationStatus(
      mkStatus({
        cooldownState: {
          // 2 minutes ago, 5-minute window → 3 minutes remaining
          lastErroredAt: new Date(NOW.getTime() - 2 * 60_000).toISOString(),
          cooldownSeconds: 300,
          consecutiveFailures: 3,
        },
      }),
      { now: NOW },
    );
    expect(text).toContain("status: cooling down (~3 minutes · 3 consecutive failures)");
  });

  it("renders 'awaiting probe' once the cooldown window has elapsed", () => {
    const text = renderConversationStatus(
      mkStatus({
        cooldownState: {
          lastErroredAt: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
          cooldownSeconds: 60,
          consecutiveFailures: 2,
        },
      }),
      { now: NOW },
    );
    expect(text).toContain("status: awaiting probe (2 consecutive failures)");
  });

  it("renders the same fields under the Closed state header", () => {
    const text = renderConversationStatus(mkStatus(), { now: NOW });
    expect(text).toContain("main · claude-sonnet-4-6 · tools: 4 · auto-recall: heuristic");
    expect(text).toContain("scope: unscoped");
    expect(text).toContain("last turn — in: 23.4k · out: 412 · budget: 180k (13%)");
    expect(text).toContain("steering: 2 rules");
    expect(text).toContain("MCP: 3 servers · 14/25 tools");
  });

  it("falls back to id tail when no alias is set", () => {
    const text = renderConversationStatus(mkStatus({ alias: undefined }), { now: NOW });
    expect(text).toContain("id aaaabbbb");
  });

  it("renders 'no turns yet' when lastTurn is null", () => {
    const text = renderConversationStatus(
      mkStatus({ lastTurn: null, messageCount: 0, lastMessageAt: null }),
      { now: NOW },
    );
    expect(text).toContain("no turns yet · budget: 180k");
    // No idle line when there are no messages.
    expect(text).not.toContain("idle:");
  });

  it("masks the -1 output sentinel as '-' (pre-migration row)", () => {
    const text = renderConversationStatus(
      mkStatus({ lastTurn: { inputTokens: 9000, outputTokens: -1 } }),
      { now: NOW },
    );
    expect(text).toContain("out: -");
    expect(text).not.toContain("-1");
  });

  it("renders 'in: -' when persisted inputTokens is null and skips the percent", () => {
    const text = renderConversationStatus(
      mkStatus({ lastTurn: { inputTokens: null, outputTokens: 200 } }),
      { now: NOW },
    );
    expect(text).toContain("in: - · out: 200 · budget: 180k");
    expect(text).not.toMatch(/\(\d+%\)/);
  });

  it("omits the budget number when contextBudget is null", () => {
    const text = renderConversationStatus(mkStatus({ contextBudget: null }), { now: NOW });
    expect(text).not.toContain("budget:");
  });

  it("omits the MCP line when mcp is null (disabled)", () => {
    const text = renderConversationStatus(mkStatus({ mcp: null }), { now: NOW });
    expect(text).not.toContain("MCP:");
    expect(text).toContain("steering: 2 rules");
  });

  it("renders only the override label when override differs from profile default", () => {
    const text = renderConversationStatus(
      mkStatus({ voiceMode: "always", profile: { ...mkStatus().profile, voiceMode: "auto" } }),
      { now: NOW },
    );
    expect(text).toContain("voice: always (override; profile default auto)");
  });

  it("renders the profile default line when override is null and default is non-auto", () => {
    const text = renderConversationStatus(
      mkStatus({ voiceMode: null, profile: { ...mkStatus().profile, voiceMode: "always" } }),
      { now: NOW },
    );
    expect(text).toContain("voice: always (profile default)");
  });

  it("hides the voice line in the unsurprising case (override=null, default=auto)", () => {
    const text = renderConversationStatus(mkStatus(), { now: NOW });
    expect(text).not.toMatch(/voice:/);
  });

  it("surfaces an explicit override even when it equals the profile default", () => {
    // Regression: an earlier version hid the override when override === default,
    // which lost the fact that the user had explicitly pinned the value (and
    // that `/voice clear` would still change semantics on a future default flip).
    const text = renderConversationStatus(
      mkStatus({ voiceMode: "always", profile: { ...mkStatus().profile, voiceMode: "always" } }),
      { now: NOW },
    );
    expect(text).toContain("voice: always (override matches profile default)");
  });

  it("surfaces an explicit auto override even when the profile default is also auto", () => {
    // Same regression — profile default `auto` is the case that was hidden
    // entirely, dropping the "explicitly overridden" signal on the floor.
    const text = renderConversationStatus(mkStatus({ voiceMode: "auto" }), { now: NOW });
    expect(text).toContain("voice: auto (override matches profile default)");
  });

  it("annotates a set memory scope via formatScope", () => {
    const text = renderConversationStatus(
      mkStatus({
        profile: {
          ...mkStatus().profile,
          memoryScope: { compartments: ["work", "technical"], trust: ["first-party"] },
        },
      }),
      { now: NOW },
    );
    expect(text).toContain("scope: compartments: work, technical / trust: first-party");
  });
});

describe("renderModelList", () => {
  it("marks current model", () => {
    const text = renderModelList(["claude-sonnet-4-6", "gpt-4o"], {
      currentModel: "gpt-4o",
    });
    expect(text).toContain("• claude-sonnet-4-6");
    expect(text).toContain("• gpt-4o ← current");
  });

  it("handles empty list", () => {
    expect(renderModelList([])).toContain("No user-selectable");
  });
});

describe("formatScope", () => {
  it("null → 'unscoped (recalls all but the restricted classes of other profiles)'", () => {
    expect(formatScope(null)).toBe(
      "unscoped (recalls all but the restricted classes of other profiles)",
    );
  });

  it("set scope renders compartments + trust", () => {
    expect(formatScope({ compartments: ["work", "technical"], trust: ["first-party"] })).toBe(
      "compartments: work, technical / trust: first-party",
    );
  });

  it("marks custom compartments with `*` and appends a legend when any custom appears", () => {
    expect(
      formatScope(
        { compartments: ["work", "dnd", "technical", "music"], trust: ["first-party"] },
        new Set(["dnd", "music"]),
      ),
    ).toBe("compartments: work, dnd*, technical, music* / trust: first-party (* = custom)");
  });

  it("omits the legend when no compartment is custom (all-core scopes stay clean)", () => {
    expect(
      formatScope(
        { compartments: ["work", "technical"], trust: ["first-party"] },
        new Set(["dnd"]),
      ),
    ).toBe("compartments: work, technical / trust: first-party");
  });

  it("an empty / missing customs set leaves output unmarked (default for callers that don't load customs)", () => {
    // Same input, no second arg → no asterisks, no legend. Lets call
    // sites that don't have the customs loaded (currently /profile list
    // and /status) keep emitting bare scope strings without leaking
    // misleading "no customs exist" through a stale empty Set.
    const out = formatScope({ compartments: ["work", "dnd"], trust: ["first-party"] });
    expect(out).not.toContain("*");
  });

  it("marks restricted classes with `!` and appends a legend when any restricted appears", () => {
    expect(
      formatScope(
        {
          compartments: ["personal"],
          trust: ["first-party"],
          profileClasses: ["intimate", "general"],
        },
        undefined,
        new Set(["intimate"]),
      ),
    ).toBe(
      "compartments: personal / trust: first-party / classes: intimate!, general (! = restricted)",
    );
  });

  it("combines * (custom) and ! (restricted) legends when both apply", () => {
    expect(
      formatScope(
        { compartments: ["work", "dnd"], trust: ["first-party"], profileClasses: ["intimate"] },
        new Set(["dnd"]),
        new Set(["intimate"]),
      ),
    ).toBe(
      "compartments: work, dnd* / trust: first-party / classes: intimate! (* = custom; ! = restricted)",
    );
  });

  it("a missing restrictedClasses set leaves classes unmarked", () => {
    const out = formatScope({
      compartments: ["personal"],
      trust: ["first-party"],
      profileClasses: ["intimate"],
    });
    expect(out).not.toContain("!");
  });

  it("appends speaker class with `(speaker)` annotation when not in the explicit list", () => {
    // Operator wrote `classes=general` but the profile speaks as `intimate`.
    // The Service auto-includes intimate in the recall filter; the rendered
    // scope must reflect that effective set so the operator isn't surprised.
    expect(
      formatScope(
        { compartments: ["personal"], trust: ["first-party"], profileClasses: ["general"] },
        undefined,
        undefined,
        "intimate",
      ),
    ).toBe("compartments: personal / trust: first-party / classes: general, intimate (speaker)");
  });

  it("does not duplicate the speaker class when already in the explicit list", () => {
    expect(
      formatScope(
        {
          compartments: ["personal"],
          trust: ["first-party"],
          profileClasses: ["general", "intimate"],
        },
        undefined,
        undefined,
        "intimate",
      ),
    ).toBe("compartments: personal / trust: first-party / classes: general, intimate");
  });

  it("composes speaker `(speaker)` annotation with `!` restricted marker on the same class", () => {
    expect(
      formatScope(
        { compartments: ["personal"], trust: ["first-party"], profileClasses: ["general"] },
        undefined,
        new Set(["intimate"]),
        "intimate",
      ),
    ).toBe(
      "compartments: personal / trust: first-party / classes: general, intimate! (speaker) (! = restricted)",
    );
  });

  it("speakerClass null leaves classes unannotated", () => {
    expect(
      formatScope(
        { compartments: ["personal"], trust: ["first-party"], profileClasses: ["general"] },
        undefined,
        undefined,
        null,
      ),
    ).toBe("compartments: personal / trust: first-party / classes: general");
  });

  it("speakerClass set but scope has no profileClasses leaves rendering unchanged", () => {
    // No `classes:` segment in the rendered output → no auto-include
    // surface to annotate. Speaker has no effect on the compartment-only
    // scope; the rendering stays the same as before.
    expect(
      formatScope(
        { compartments: ["work"], trust: ["first-party"] },
        undefined,
        undefined,
        "intimate",
      ),
    ).toBe("compartments: work / trust: first-party");
  });
});
