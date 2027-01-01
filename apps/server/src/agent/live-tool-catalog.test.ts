/**
 * What a turn's tools are, over the real built-ins and one source of each
 * other kind: recorded requests and prompt caches hold their names, order,
 * schemas and bytes.
 */

import { ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import { constantResolver } from "../llm/resolver.js";
import type { Runner } from "../mcp/client/runner.js";
import type { McpToolDescriptor } from "../mcp/config.js";
import { McpRegistryImpl } from "../mcp/registry.js";
import { DrizzleMcpStore } from "../mcp/store/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import type { SkillRunner, SkillToolDef } from "../skills/runner.js";
import { skillTools } from "../skills/skill-tool-builder.js";
import { expectDefined } from "../test/assertions.js";
import { mockProvider } from "../test/factories.js";
import { approvePinnedTool } from "../test/mcp.js";
import { createTestDatabase } from "../test/pglite.js";
import type { AttachmentStore } from "../transport/attachment-store.js";
import { builtInToolSpecs, builtInTools } from "./built-ins.js";
import type { CoreMemoryScope } from "./core-memory/scope.js";
import { createDocumentTools } from "./document-tools.js";
import { ImageToolsLoader } from "./image-tools-loader.js";
import { buildLiveToolCatalog, type ToolProvider } from "./live-tool-catalog.js";
import type { Service } from "./service.js";
import type { AgentStore } from "./store/index.js";
import { subAgentTools } from "./subagent/sub-agent-tool-builder.js";
import type { ProfileToolSet, ToolSource } from "./tool-matchers.js";
import { createDefaultTools } from "./tools.js";
import { freezeToolTable } from "./turn-tools.js";
import { createWebTools } from "./web-tools.js";

const USER = "0190a5f0-0000-7000-8000-000000000001";
const PROFILE = "0190a5f0-0000-7000-8000-000000000002";

let tx: Transactor;
let close: () => Promise<void>;
let mcpRegistry: McpRegistryImpl;

const MCP_TOOLS: McpToolDescriptor[] = [
  {
    name: "send",
    description: "Send a mail",
    inputSchema: { type: "object", properties: { to: { type: "string" }, body: {} } },
  },
  { name: "read", description: "Read a mail", inputSchema: { type: "object", required: ["id"] } },
  { name: "wipe", description: "Never approved", inputSchema: { type: "object" } },
];

const skill = (name: string): SkillToolDef => ({
  name,
  tier: "wasm",
  riskTier: "auto",
  gitSha: "abc",
  description: `The ${name} skill`,
  inputs: { type: "object", properties: { z: { type: "string" }, a: { type: "number" } } },
});

beforeAll(async () => {
  ({ tx, close } = await createTestDatabase());
  const runner: Runner = {
    spawn: async () => ({
      callTool: vi.fn(),
      listTools: async () => ok(MCP_TOOLS),
      onToolsChanged: () => () => {},
      onClose: () => () => {},
      close: async () => {},
    }),
  };
  const store = new DrizzleMcpStore();
  mcpRegistry = new McpRegistryImpl({
    store,
    secrets: mock<SecretsStore>(),
    runInTx: tx,
    runner,
    callTimeoutMs: 1_000,
    idleEvictionMs: 60_000,
    maxSessionsPerServer: 1,
    toolBudget: 25,
    onApprovalsWithdrawn: () => {},
  });
  const config = { transport: "http" as const, url: "https://mail.example/mcp", headers: {} };
  const server = await tx((trx) => store.addServer(trx, { name: "mail", config, enabled: true }));
  (await mcpRegistry.approveServer(server.id))._unsafeUnwrap();
  await approvePinnedTool(mcpRegistry, server.id, "send");
  await approvePinnedTool(mcpRegistry, server.id, "read");
});

afterAll(async () => {
  await mcpRegistry.stop();
  await close();
});

function catalog(profile: ProfileToolSet, coreMemoryScope: CoreMemoryScope = OPEN_SCOPE) {
  const agentStore = mock<AgentStore>();
  const provider = {
    id: "p-1",
    name: "fal",
    type: "fal" as const,
    baseUrl: null,
    secretId: "sec-1",
    attrs: {},
  };
  agentStore.listImageProviders.mockResolvedValue([provider]);
  agentStore.listImageModelsWithProvider.mockResolvedValue([
    {
      id: "m-1",
      providerId: "p-1",
      name: "fal/flux-dev",
      modelString: "fal-ai/flux/dev",
      description: "balanced",
      capabilities: { aspectRatios: ["1:1"], seed: true },
      userSelectable: true,
      provider,
    },
  ]);
  agentStore.listSubAgents.mockImplementation(async (_tx, userId) =>
    userId === USER
      ? [{ id: "s", name: "poet", description: "Writes verse", systemPrompt: null, model: "m" }]
      : [],
  );
  const secretsStore = mock<SecretsStore>();
  secretsStore.getSecretById.mockResolvedValue("key");
  const attachments = mock<AttachmentStore>();
  const skillRunner = mock<SkillRunner>();
  skillRunner.listToolDefs.mockResolvedValue([
    skill("digest"),
    skill("web_search"),
    skill("mcp__mail__send"),
  ]);
  const tools = createDefaultTools(
    builtInToolSpecs({
      webTools: createWebTools("key", "key", async () => []),
      documentTools: createDocumentTools(attachments),
    }),
    "UTC",
  );
  return buildLiveToolCatalog(
    {
      toolProviders: [
        builtInTools(tools),
        new ImageToolsLoader({ runInTx: tx, agentStore, secretsStore, attachments }),
        subAgentTools({
          runInTx: tx,
          agentStore,
          resolveProvider: constantResolver(mockProvider()),
        }),
        skillTools(skillRunner),
        mcpRegistry,
      ],
    },
    { userId: USER, profileId: PROFILE, coreMemoryScope, profile },
  );
}

const OPEN_SCOPE: CoreMemoryScope = { kind: "unclassed" };
const shared = (...toolSet: string[]): ProfileToolSet => ({ toolSet, private: false });

const names = async (...args: Parameters<typeof catalog>) =>
  (await catalog(...args)).snapshot().map(({ name }) => name);

describe("buildLiveToolCatalog", () => {
  it("offers built-ins, images, sub-agents, skills and approved server tools, in that order", async () => {
    expect(await names(shared("*"))).toMatchInlineSnapshot(`
      [
        "get_current_time",
        "memory_recall",
        "memory_retain",
        "memory_reflect",
        "web_search",
        "web_answer",
        "fetch_url",
        "read_file",
        "write_file",
        "edit_file",
        "list_files",
        "core_memory_update",
        "core_memory_read",
        "send_document",
        "schedule_task",
        "list_tasks",
        "remove_task",
        "define_pipeline",
        "activate_pipeline",
        "list_pipelines",
        "start_pipeline",
        "delegate_coding",
        "register_skill",
        "draft_skill",
        "generate_image",
        "subagent__poet",
        "digest",
        "mcp__mail__send",
        "mcp__mail__read",
      ]
    `);
  });

  it("freezes each source's tools with their schemas in the order they were written", async () => {
    const live = await catalog(shared("generate_image", "subagent__*", "digest", "mcp__mail__*"));
    expect(freezeToolTable(live)).toMatchInlineSnapshot(
      `"[{"name":"generate_image","description":"Generate an image from a text description. The image is returned to the user.\\n\\nChoose the model based on the task:\\n- \`flux-dev\` — balanced (ratios: 1:1)\\n\\nWrite a detailed prompt — describe subject, style, composition, colors, and mood. The prompt is the main lever for image quality.","inputSchema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"prompt":{"type":"string","minLength":1,"description":"Detailed image description"},"model":{"default":"flux-dev","description":"Model — choose based on task (see tool description)","type":"string","enum":["flux-dev"]},"aspectRatio":{"description":"Aspect ratio (if model supports it)","type":"string","enum":["1:1"]},"seed":{"description":"Seed (if model honors it)","type":"integer","minimum":-9007199254740991,"maximum":9007199254740991},"referenceImage":{"description":"AttachmentStore path of an image to edit: for a user's image, the path in the \`Image <n>: <path> (<name>)\` label before it. Only valid for models marked \`[needs reference image]\` or \`[optional reference image]\`.","type":"string"},"negativePrompt":{"description":"Free-form description of what to avoid in the image. Only forwarded for models marked \`[supports negativePrompt]\`; silently dropped for models that don't accept one.","type":"string","maxLength":2000}},"required":["prompt","model"],"additionalProperties":false},"parallelSafe":true,"invocationBudget":2,"retry":"safe","source":"cogmo"},{"name":"subagent__poet","description":"Writes verse","inputSchema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"task":{"type":"string","minLength":1,"description":"The self-contained subtask for the specialist to perform."},"context":{"description":"Optional supporting context the specialist needs. It has no memory, file, or tool access — pass everything it requires here.","type":"string"}},"required":["task"],"additionalProperties":false},"parallelSafe":true,"sideEffectful":false,"invocationBudget":3,"retry":"safe","source":"cogmo"},{"name":"digest","description":"The digest skill","inputSchema":{"type":"object","properties":{"z":{"type":"string"},"a":{"type":"number"}}},"retry":"safe","source":"skill"},{"name":"mcp__mail__send","description":"The mcp__mail__send skill","inputSchema":{"type":"object","properties":{"z":{"type":"string"},"a":{"type":"number"}}},"retry":"safe","source":"skill"},{"name":"mcp__mail__read","description":"Read a mail","inputSchema":{"type":"object","required":["id"]},"retry":"once","source":"mcp"}]"`,
    );
  });

  it("keeps the skill an approved server's tool shares a name with, and a built-in over a skill", async () => {
    const live = await catalog(shared("*"));
    const winner = (name: string) => {
      const { source, retry, requires } = expectDefined(live.get(name), name);
      return { source, retry, requires };
    };
    expect(winner("mcp__mail__send")).toEqual({
      source: "skill",
      retry: "safe",
      requires: "any_turn",
    });
    expect(winner("web_search")).toMatchObject({ source: undefined });
    expect(winner("mcp__mail__read")).toMatchObject({ source: "mcp", retry: "once" });
  });

  it("offers a private profile what it names, and no skill under another source's name", async () => {
    const profile = {
      toolSet: ["*", "web_search", "memory_retain", "digest", "mcp__mail__*"],
      private: true,
    };
    expect(await names(profile)).toEqual([
      "web_search",
      "digest",
      "mcp__mail__read",
      "mcp__mail__send",
    ]);
  });

  it("leaves the core-memory tools out of a turn without core memory", async () => {
    const offered = await names(shared("core_memory_*", "memory_recall"), { kind: "none" });
    expect(offered).toEqual(["memory_recall"]);
  });

  it("offers a profile without a tool set nothing", async () => {
    expect(await names(shared())).toEqual([]);
  });

  /** A provider of tools by these names, each answering with its source. */
  const offering = (source: ToolSource, ...toolNames: string[]): ToolProvider => ({
    source,
    resolveTools: async () =>
      toolNames.map((name) => ({
        name,
        description: name,
        inputSchema: { type: "object" },
        retry: "safe",
        requires: "any_turn",
        handler: async () => ok(source),
      })),
  });
  const compose = async (toolSet: string[], ...toolProviders: ToolProvider[]) => {
    const live = await buildLiveToolCatalog(
      { toolProviders },
      {
        userId: USER,
        profileId: PROFILE,
        coreMemoryScope: OPEN_SCOPE,
        profile: shared(...toolSet),
      },
    );
    return live.snapshot();
  };

  it("says whose each tool is", async () => {
    const live = await compose(
      ["*"],
      offering("cogmo", "a"),
      offering("skill", "b"),
      offering("mcp", "mcp__c__d"),
    );
    expect(live.map(({ source }) => source)).toEqual([undefined, "skill", "mcp"]);
  });

  it("keeps the earlier provider's tool on a shared name", async () => {
    const live = await compose(["*"], offering("cogmo", "a"), offering("skill", "b", "a", "c"));
    expect(live.map(({ name }) => name)).toEqual(["a", "b", "c"]);
    expect(await live[0]?.handler({}, mock<Service>())).toEqual(ok("cogmo"));
  });

  it("matches names and patterns over every source", async () => {
    const live = await compose(
      ["memory_*", "mcp__github__*"],
      offering("cogmo", "memory_recall", "get_current_time"),
      offering("skill", "summarize"),
      offering("mcp", "mcp__github__create_pr", "mcp__linear__list"),
    );
    expect(live.map(({ name }) => name)).toEqual(["memory_recall", "mcp__github__create_pr"]);
  });
});
