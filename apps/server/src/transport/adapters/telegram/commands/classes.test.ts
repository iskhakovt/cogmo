import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mkCtx, transportWith } from "../../../../test/telegram/command-fixtures.js";
import { handleClasses } from "./classes.js";

describe("handleClasses", () => {
  it("rejects /classes add with reserved name 'clear' before calling Transport", async () => {
    const create = vi.fn().mockResolvedValue(ok({} as never));
    const transport = transportWith({ profileClasses: { create } });
    const ctx = mkCtx("add clear something descriptive");
    await handleClasses(transport, ctx);
    expect(create).not.toHaveBeenCalled();
    expect(ctx.reply.mock.calls[0]?.[0]).toContain('"clear" is reserved');
  });

  it("rejects /classes add CLEAR (case-insensitive)", async () => {
    const create = vi.fn().mockResolvedValue(ok({} as never));
    const transport = transportWith({ profileClasses: { create } });
    const ctx = mkCtx("add CLEAR description");
    await handleClasses(transport, ctx);
    expect(create).not.toHaveBeenCalled();
  });

  it("/classes add <name> <desc> with a normal name calls profileClasses.create", async () => {
    const create = vi.fn().mockResolvedValue(
      ok({
        id: "c-1",
        userId: "u-1",
        name: "intimate",
        description: "for emotional / relationship topics",
        createdAt: new Date("2026-04-16T12:00:00Z"),
      }),
    );
    const transport = transportWith({ profileClasses: { create } });
    const ctx = mkCtx("add intimate for emotional / relationship topics");
    await handleClasses(transport, ctx);
    expect(create).toHaveBeenCalledWith("1", {
      name: "intimate",
      description: "for emotional / relationship topics",
    });
    expect(ctx.reply.mock.calls[0]?.[0]).toContain('Registered class "intimate"');
  });

  it("/classes add with no args replies with usage", async () => {
    const transport = transportWith();
    const ctx = mkCtx("add");
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("Usage: /classes");
  });

  it("/classes add with name but missing description replies with usage", async () => {
    const create = vi.fn();
    const transport = transportWith({ profileClasses: { create } });
    const ctx = mkCtx("add intimate");
    await handleClasses(transport, ctx);
    expect(create).not.toHaveBeenCalled();
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("Usage: /classes");
  });

  it("/classes add surfaces profile_class_name_taken from Transport", async () => {
    const create = vi
      .fn()
      .mockResolvedValue(err({ code: "profile_class_name_taken", name: "intimate" }));
    const transport = transportWith({ profileClasses: { create } });
    const ctx = mkCtx("add intimate desc");
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain('"intimate" already exists');
  });

  it("bare /classes lists registered classes", async () => {
    const list = vi.fn().mockResolvedValue(
      ok([
        {
          id: "c-1",
          userId: "u-1",
          name: "intimate",
          description: "for emotional / relationship topics",
          restricted: false,
          createdAt: new Date("2026-04-16T12:00:00Z"),
        },
        {
          id: "c-2",
          userId: "u-1",
          name: "general",
          description: "default for assistant-style profiles",
          restricted: false,
          createdAt: new Date("2026-04-16T12:00:00Z"),
        },
      ]),
    );
    const transport = transportWith({ profileClasses: { list } });
    const ctx = mkCtx();
    await handleClasses(transport, ctx);
    expect(list).toHaveBeenCalledWith("1");
    const reply = ctx.reply.mock.calls[0]?.[0];
    expect(reply).toContain("intimate");
    expect(reply).toContain("for emotional / relationship topics");
    expect(reply).toContain("general");
    // No restricted classes → no `(restricted)` marker, no legend.
    expect(reply).not.toContain("(restricted)");
  });

  it("/classes list annotates restricted classes and appends a legend", async () => {
    const list = vi.fn().mockResolvedValue(
      ok([
        {
          id: "c-1",
          userId: "u-1",
          name: "intimate",
          description: "for emotional / relationship topics",
          restricted: true,
          createdAt: new Date("2026-04-16T12:00:00Z"),
        },
        {
          id: "c-2",
          userId: "u-1",
          name: "general",
          description: "default for assistant-style profiles",
          restricted: false,
          createdAt: new Date("2026-04-16T12:00:00Z"),
        },
      ]),
    );
    const transport = transportWith({ profileClasses: { list } });
    const ctx = mkCtx();
    await handleClasses(transport, ctx);
    const reply = ctx.reply.mock.calls[0]?.[0] as string;
    expect(reply).toMatch(/intimate \(restricted\)/);
    expect(reply).not.toMatch(/general \(restricted\)/);
    expect(reply).toContain("readers must opt in");
  });

  it("explicit /classes list uses the same path", async () => {
    const list = vi.fn().mockResolvedValue(ok([]));
    const transport = transportWith({ profileClasses: { list } });
    const ctx = mkCtx("list");
    await handleClasses(transport, ctx);
    expect(list).toHaveBeenCalled();
  });

  it("bare /classes with empty registry replies with the bootstrap hint", async () => {
    const list = vi.fn().mockResolvedValue(ok([]));
    const transport = transportWith({ profileClasses: { list } });
    const ctx = mkCtx();
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("/classes add");
  });

  it("bare /classes surfaces identity_rejected via errorMessage", async () => {
    const list = vi.fn().mockResolvedValue(err({ code: "identity_rejected" }));
    const transport = transportWith({ profileClasses: { list } });
    const ctx = mkCtx();
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("not authorized");
  });

  it("/classes rm <name> calls profileClasses.delete", async () => {
    const del = vi.fn().mockResolvedValue(ok(undefined));
    const transport = transportWith({ profileClasses: { delete: del } });
    const ctx = mkCtx("rm intimate");
    await handleClasses(transport, ctx);
    expect(del).toHaveBeenCalledWith("1", "intimate", { confirm: false });
    expect(ctx.reply.mock.calls[0]?.[0]).toContain('"intimate" removed');
  });

  it("/classes rm lists the blocks it would delete and the command that confirms", async () => {
    const del = vi
      .fn()
      .mockResolvedValue(
        err({ code: "profile_class_has_blocks", keys: ["identity", "preferences"] }),
      );
    const transport = transportWith({ profileClasses: { delete: del } });
    const ctx = mkCtx("rm game");
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toBe(
      'Removing class "game" deletes its core-memory blocks: identity, preferences. ' +
        "To go ahead: /classes rm game confirm",
    );
  });

  it("/classes rm <name> confirm passes the confirmation", async () => {
    const del = vi.fn().mockResolvedValue(ok(undefined));
    const transport = transportWith({ profileClasses: { delete: del } });
    await handleClasses(transport, mkCtx("rm game confirm"));
    expect(del).toHaveBeenCalledWith("1", "game", { confirm: true });
  });

  it("/classes rm with a word other than confirm replies with usage", async () => {
    const del = vi.fn();
    const transport = transportWith({ profileClasses: { delete: del } });
    const ctx = mkCtx("rm game now");
    await handleClasses(transport, ctx);
    expect(del).not.toHaveBeenCalled();
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("Usage: /classes");
  });

  it("/classes remove and /classes delete both alias to rm", async () => {
    const del = vi.fn().mockResolvedValue(ok(undefined));
    const transport = transportWith({ profileClasses: { delete: del } });
    await handleClasses(transport, mkCtx("remove intimate"));
    await handleClasses(transport, mkCtx("delete intimate"));
    expect(del).toHaveBeenCalledTimes(2);
  });

  it("/classes rm with no args replies with usage", async () => {
    const transport = transportWith();
    const ctx = mkCtx("rm");
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("Usage: /classes");
  });

  it.each([
    {
      why: "in use, naming the profiles and how to free it",
      error: { code: "profile_class_in_use" as const, assigned: ["a", "b"], scoped: ["c"] },
      says: [
        'it is the class of "a", "b" (clear it with /profile class)',
        'the memory scope of "c" names it (change it with /profile scope)',
      ],
    },
    {
      why: "restricted, saying what unrestricting does",
      error: { code: "profile_class_restricted" as const, name: "intimate" },
      says: ["/classes unrestrict intimate", "open to your other profiles"],
    },
  ])("/classes rm refuses a class $why", async ({ error, says }) => {
    const del = vi.fn().mockResolvedValue(err(error));
    const ctx = mkCtx("rm intimate");
    await handleClasses(transportWith({ profileClasses: { delete: del } }), ctx);
    for (const part of says) expect(ctx.reply.mock.calls[0]?.[0]).toContain(part);
  });

  it("/classes add names the profiles whose scope would read the new class", async () => {
    const create = vi
      .fn()
      .mockResolvedValue(
        err({ code: "profile_class_named_in_scope", name: "intimate", profiles: ["notes"] }),
      );
    const ctx = mkCtx("add intimate relationships");
    await handleClasses(transportWith({ profileClasses: { create } }), ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain(
      'The memory scope of "notes" already names "intimate"',
    );
  });

  it("/classes rm surfaces profile_class_not_found", async () => {
    const del = vi
      .fn()
      .mockResolvedValue(err({ code: "profile_class_not_found", name: "no-such" }));
    const transport = transportWith({ profileClasses: { delete: del } });
    const ctx = mkCtx("rm no-such");
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain('No profile class named "no-such"');
  });

  it("unknown subcommand replies with usage", async () => {
    const transport = transportWith();
    const ctx = mkCtx("frobnicate");
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("Usage: /classes");
  });

  it("/classes restrict <name> calls profileClasses.setRestricted with true", async () => {
    const setRestricted = vi.fn().mockResolvedValue(ok(undefined));
    const transport = transportWith({ profileClasses: { setRestricted } });
    const ctx = mkCtx("restrict intimate");
    await handleClasses(transport, ctx);
    expect(setRestricted).toHaveBeenCalledWith("1", "intimate", true, { confirm: false });
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("marked restricted");
  });

  it("/classes unrestrict <name> calls profileClasses.setRestricted with false", async () => {
    const setRestricted = vi.fn().mockResolvedValue(ok({ overrideDeleted: false }));
    const transport = transportWith({ profileClasses: { setRestricted } });
    const ctx = mkCtx("unrestrict intimate");
    await handleClasses(transport, ctx);
    expect(setRestricted).toHaveBeenCalledWith("1", "intimate", false, { confirm: false });
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("no longer restricted");
  });

  it.each([
    {
      opens: true,
      deletesIdentity: false,
      effects:
        "lets your other profiles read everything it has remembered so far, and deletes an identity block of its own that it saves before you confirm",
    },
    {
      opens: false,
      deletesIdentity: true,
      effects: "deletes the class's own identity block, so it reads the shared one",
    },
    {
      opens: true,
      deletesIdentity: true,
      effects:
        "lets your other profiles read everything it has remembered so far, and deletes the class's own identity block, so it reads the shared one",
    },
  ])(
    "/classes unrestrict says what it does and how to confirm (opens $opens, identity $deletesIdentity)",
    async ({ effects, ...change }) => {
      const setRestricted = vi
        .fn()
        .mockResolvedValue(
          err({ code: "profile_class_unrestrict_unconfirmed", name: "game", ...change }),
        );
      const ctx = mkCtx("unrestrict game");
      await handleClasses(transportWith({ profileClasses: { setRestricted } }), ctx);
      expect(ctx.reply).toHaveBeenCalledWith(
        `Unrestricting "game" ${effects}. To go ahead: /classes unrestrict game confirm`,
      );
    },
  );

  it("/classes unrestrict <name> confirm passes the confirmation and names the deleted override", async () => {
    const setRestricted = vi.fn().mockResolvedValue(ok({ overrideDeleted: true }));
    const transport = transportWith({ profileClasses: { setRestricted } });
    const ctx = mkCtx("unrestrict game confirm");
    await handleClasses(transport, ctx);
    expect(setRestricted).toHaveBeenCalledWith("1", "game", false, { confirm: true });
    expect(ctx.reply.mock.calls[0]?.[0]).toBe(
      'Class "game" no longer restricted. Its own identity block was deleted, so it reads the ' +
        "shared one. Recall returns to open-by-default for this class.",
    );
  });

  it("/classes restrict takes no confirm", async () => {
    const setRestricted = vi.fn();
    const transport = transportWith({ profileClasses: { setRestricted } });
    const ctx = mkCtx("restrict game confirm");
    await handleClasses(transport, ctx);
    expect(setRestricted).not.toHaveBeenCalled();
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("Usage: /classes");
  });

  it("/classes restrict with no name replies with usage", async () => {
    const transport = transportWith();
    const ctx = mkCtx("restrict");
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("Usage: /classes");
  });

  it("/classes restrict surfaces profile_class_not_found", async () => {
    const setRestricted = vi
      .fn()
      .mockResolvedValue(err({ code: "profile_class_not_found", name: "no-such" }));
    const transport = transportWith({ profileClasses: { setRestricted } });
    const ctx = mkCtx("restrict no-such");
    await handleClasses(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain('No profile class named "no-such"');
  });
});
