/// <reference path="../../test/vitest.d.ts" />

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ResourceMetrics } from "@opentelemetry/sdk-metrics";
import { asc, sql as drizzleSql, eq } from "drizzle-orm";
import { connect } from "inngest/connect";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { conversations, messages, voiceConfig } from "../agent/store/schema.js";
import { db, transactor } from "../db/index.js";
import { bootstrap } from "../index.js";
import type { EventPublisher } from "../inngest/durable.js";
import { buildInboundArrivedEvent, directOutbound } from "../inngest/events.js";
import { deriveMasterKey, parseMasterKey } from "../secrets/encryption.js";
import { DrizzleSecretsStore } from "../secrets/store/index.js";
import type { TemporalConnection } from "../temporal/client.js";
import { createAttachmentStore } from "../transport/attachment-store.js";
import { channelSessions, channels, inboundMessages } from "../transport/store/schema.js";
import { OpenAIVoiceProvider } from "../voice/openai.js";
import { expectDefined } from "./assertions.js";
import { pinOrgProfileToCassetteModel } from "./cassette-model.js";
import { createFalFetch } from "./fal-mock.js";
import { type FileWorker, startFileWorker } from "./file-worker.js";
import { fileDefaultUserId, fileLlmockUrl } from "./integration-file.js";
import { createOpenAIVoiceFetch } from "./openai-voice-mock.js";
import { type OtelHarness, setupOtelHarness } from "./otel-harness.js";

let connection: Awaited<ReturnType<typeof connect>>;
let temporalWorker: FileWorker | undefined;
/** What the app emits through, which routes `inbound/arrived` to its Temporal router. */
let publisher: EventPublisher;
/** Closed in `afterAll`: `bootstrap()` keeps the Temporal connection its boot check opened. */
let temporal: TemporalConnection | undefined;
let otel: OtelHarness;
/** The org profile `bootstrap()` resolves as the default, whose `*` tool set offers the image tool the cassettes call. */
let profileId: string;

const VOICE_FIXTURE_DIR = "./test/fixtures/voice";
const INBOUND_OGG_PATH = join(VOICE_FIXTURE_DIR, "inbound.ogg");
const INBOUND_PHRASE = "Hello, this is the voice integration test.";

interface CapturedOutbound {
  platformAddress: string;
  content: string;
  images?: Array<{ data: string; mediaType: string }> | undefined;
  voice?: { data: string; mediaType: string } | undefined;
}
// File-scoped capture buffer for `adapter/direct/outbound` events. A dedicated
// Inngest function (registered alongside the app's functions) pushes each
// event here, letting tests assert on delivery without polling the dev server.
const capturedOutbound: CapturedOutbound[] = [];

beforeAll(async () => {
  // Set up the OTel harness BEFORE bootstrap so the global tracer/meter
  // providers exist by the time domain modules first call startSpan/record.
  // ProxyTracer caches its delegate on first use, so this ordering matters.
  otel = setupOtelHarness();

  // Wire app in-process and register Inngest functions via connect mode (WebSocket).
  // Connect mode self-registers with the Inngest dev server — no discovery needed.
  // providerOverride: tests use llmock fixtures, not a real LLM provider from DB.
  // In RECORD=1, llmock proxies to real Anthropic and forwards the
  // Authorization header as-is — pass the real key when recording.
  const { AnthropicProvider } = await import("../llm/anthropic.js");
  const anthropicKey =
    process.env.RECORD === "1" ? (process.env.ANTHROPIC_API_KEY ?? "test-key") : "test-key";
  const provider = new AnthropicProvider(anthropicKey, fileLlmockUrl());

  // Scoped fetch wrapper for fal.ai traffic — intercepts fal endpoints only,
  // delegates everything else to global fetch. Passed to the fal provider
  // via `createFal({ fetch })` so Anthropic/S3/etc. calls are untouched.
  const falFetchOverride = createFalFetch({
    mode: process.env.RECORD === "1" ? "record" : "replay",
    fixturePath: "./test/fixtures/fal",
  });

  // Same shape for OpenAI voice (`/v1/audio/speech` and
  // `/v1/audio/transcriptions`) — wired through `OpenAIVoiceConfig.fetch`
  // by bootstrap when `voiceFetchOverride` is passed.
  const voiceFetchOverride = createOpenAIVoiceFetch({
    mode: process.env.RECORD === "1" ? "record" : "replay",
    fixturePath: VOICE_FIXTURE_DIR,
  });

  // Seed `voice_config` BEFORE bootstrap — bootstrap reads voice_config
  // exactly once at boot to construct the OpenAIVoiceProvider. Inserting
  // afterwards has no effect on the running pipeline.
  await seedVoiceConfig();
  await transactor(db)(pinOrgProfileToCassetteModel);

  const app = await bootstrap({
    providerOverride: provider,
    falFetchOverride,
    voiceFetchOverride,
  });
  const { inngest, functions, profile, orchestration } = app;
  profileId = profile.id;
  temporal = orchestration.temporal;
  publisher = orchestration.publisher;

  // Capture directOutbound events for test assertions — same pattern the
  // app uses, just consumed by the test harness instead of a console client.
  const captureOutbound = inngest.createFunction(
    { id: "test-capture-outbound", triggers: [directOutbound] },
    async ({ event }) => {
      capturedOutbound.push(event.data);
      return { captured: true };
    },
  );

  connection = await connect({
    apps: [{ client: inngest, functions: [...functions, captureOutbound] }],
  });
  temporalWorker = await startFileWorker(app);
});

afterAll(async () => {
  if (connection) await connection.close();
  await temporalWorker?.stop();
  await temporal?.close();
  if (otel) await otel.shutdown();
});

// Reset the outbound capture buffer between tests so events from a previous
// test can't leak into a later test's `waitForOutbound` search.
beforeEach(async () => {
  capturedOutbound.length = 0;
  await otel.reset();
});

/**
 * Seed a single `voice_config` row + matching `secrets` entry so bootstrap
 * wires the OpenAIVoiceProvider. The OpenAI key is "test-openai-key" in
 * replay (the interceptor never touches the network); record mode requires
 * a real key in `OPENAI_API_KEY` and the interceptor forwards it.
 */
async function seedVoiceConfig() {
  if (!process.env.COGMO_MASTER_KEY) {
    throw new Error("COGMO_MASTER_KEY not set — integration setup must run first");
  }
  const masterKey = deriveMasterKey(
    parseMasterKey(process.env.COGMO_MASTER_KEY),
    "cogmo/secrets-at-rest/v1",
  );
  const secrets = new DrizzleSecretsStore(masterKey);
  const tx = transactor(db);
  const apiKey =
    process.env.RECORD === "1" ? (process.env.OPENAI_API_KEY ?? "") : "test-openai-key";
  if (process.env.RECORD === "1" && !apiKey) {
    throw new Error("RECORD=1 requires OPENAI_API_KEY to capture voice fixtures");
  }
  const { id: secretId } = await tx((trx) =>
    secrets.putSecret(trx, { name: "voice_openai_key", plaintext: apiKey }),
  );

  await db.execute(drizzleSql`DELETE FROM voice_config`);
  await db.insert(voiceConfig).values({
    ttsSecretId: secretId,
    sttSecretId: secretId,
    ttsProvider: "openai",
    ttsModel: "gpt-4o-mini-tts",
    ttsVoice: "alloy",
    sttProvider: "openai",
    sttModel: "gpt-4o-mini-transcribe",
  });
}

/**
 * Read the inbound voice fixture clip. Bootstrapped on first record run by
 * TTS-ing INBOUND_PHRASE directly against OpenAI (no interceptor) so we
 * don't end up with a duplicate `tts-{model}-{voice}-{sha256(INBOUND_PHRASE)}`
 * fixture sitting next to `inbound.ogg` with byte-identical content — the
 * pipeline never TTS's the inbound phrase, only the assistant's reply, so
 * no replay path needs the inbound-phrase TTS fixture.
 */
async function loadInboundOgg(): Promise<Buffer> {
  try {
    return await readFile(INBOUND_OGG_PATH);
  } catch {
    if (process.env.RECORD !== "1") {
      throw new Error(
        `Missing fixture ${INBOUND_OGG_PATH}. Run once with \`pnpm test:record\` to seed (voice + LLM fixtures are both required; ensure OPENAI_API_KEY + ANTHROPIC_API_KEY are set in .env).`,
      );
    }
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("RECORD=1 requires OPENAI_API_KEY");
    // Bypass the interceptor so the bootstrap call doesn't write a
    // tts-{model}-{voice}-{sha256(INBOUND_PHRASE)}.ogg fixture next to
    // inbound.ogg with identical bytes. Goes straight to OpenAI.
    const provider = new OpenAIVoiceProvider({ apiKey });
    const result = await provider.tts({
      text: INBOUND_PHRASE,
      voice: "alloy",
      model: "gpt-4o-mini-tts",
      format: "ogg",
    });
    await mkdir(dirname(INBOUND_OGG_PATH), { recursive: true });
    await writeFile(INBOUND_OGG_PATH, result.audio);
    return result.audio;
  }
}

/**
 * Wait until every name in `requiredNames` has been seen, merging the data
 * points collected across polls, then return them.
 *
 * DELTA temporality drains the accumulator on every `collect()`, so a metric
 * reported in one poll is gone from the next. Requiring all names in a single
 * snapshot is therefore unsatisfiable whenever two of them land in different
 * polling windows: the first collect takes one and consumes it, the second
 * takes the other, and no snapshot ever holds both — which reads as "nothing
 * recorded" once every delta has been drained. Retrying cannot converge on
 * that, so the polls are accumulated.
 *
 * Merged rather than first-sighting-wins, because a drained delta is gone:
 * keeping only the first would discard every later data point for a name that
 * has already appeared, so in-process work unrelated to this turn could
 * satisfy the requirement while the turn's own measurements were collected and
 * thrown away — assertions passing on someone else's telemetry. Merging also
 * keeps a multi-iteration turn whole, since its points arrive across several
 * collects.
 *
 * The retry covers the gap between the assistant row committing inside
 * `persist-new-messages` and the step returning, where the iteration count is
 * recorded.
 */
type CollectedMetric = ResourceMetrics["scopeMetrics"][number]["metrics"][number];

type CollectedPoint = CollectedMetric["dataPoints"][number];

/**
 * Every data point collected for `name`, across all of the polls.
 *
 * Built by hand rather than with `flatMap`: `dataPoints` is a union of arrays
 * across the metric variants, and `flatMap` over that collapses to whichever
 * element type it picks first instead of the union.
 */
function pointsFor(collected: ReadonlyArray<CollectedMetric>, name: string): CollectedPoint[] {
  const points: CollectedPoint[] = [];
  for (const metric of collected) {
    if (metric.descriptor.name === name) points.push(...metric.dataPoints);
  }
  return points;
}

async function collectMetricsWhen(otel: OtelHarness, requiredNames: ReadonlyArray<string>) {
  const collected: CollectedMetric[] = [];
  return vi.waitFor(
    async () => {
      for (const metric of (await otel.collectMetrics()).scopeMetrics.flatMap((s) => s.metrics)) {
        if (metric.dataPoints.length > 0) collected.push(metric);
      }
      const seen = new Set(collected.map((metric) => metric.descriptor.name));
      const missing = requiredNames.filter((name) => !seen.has(name));
      if (missing.length > 0) {
        const found = [...seen].sort();
        throw new Error(
          `metrics not yet recorded: ${missing.join(", ")} — seen so far: ${
            found.length > 0 ? found.join(", ") : "(nothing)"
          }`,
        );
      }
      return collected;
    },
    { timeout: 5_000, interval: 100 },
  );
}

/** The finished spans, once one named `name` is among them. A span is exported when it ends. */
async function collectSpansWhen(otel: OtelHarness, name: string) {
  return vi.waitFor(
    () => {
      const spans = otel.getSpans();
      if (!spans.some((s) => s.name === name)) {
        const found = [...new Set(spans.map((s) => s.name))].sort();
        throw new Error(
          `span not yet finished: ${name} — seen so far: ${
            found.length > 0 ? found.join(", ") : "(nothing)"
          }`,
        );
      }
      return spans;
    },
    { timeout: 5_000, interval: 100 },
  );
}

async function waitForAssistantMessage(conversationId: string) {
  return vi.waitFor(
    async () => {
      const rows = await db
        .select()
        .from(messages)
        .where(eq(messages.conversationId, conversationId));
      const match = rows.find((r) => r.role === "assistant");
      if (!match) throw new Error("no assistant message yet");
      return match;
    },
    { timeout: 30_000, interval: 500 },
  );
}

/**
 * Poll the captured directOutbound buffer for an event matching `predicate`.
 *
 * `conversationId` is used only to label the timeout error message — correlation
 * against the actual event is done by the caller via `predicate` (typically
 * matching on the `platformAddress` we set per-test to disambiguate runs).
 */
async function waitForOutbound(
  conversationId: string,
  predicate: (e: CapturedOutbound) => boolean,
  timeoutMs = 30_000,
): Promise<CapturedOutbound> {
  return vi.waitFor(
    () => {
      const match = capturedOutbound.find(predicate);
      if (!match) throw new Error(`no directOutbound for ${conversationId} yet`);
      return match;
    },
    { timeout: timeoutMs, interval: 500 },
  );
}

describe("message pipeline", () => {
  it("processes inbound/arrived end-to-end", async () => {
    const defaultUserId = fileDefaultUserId();

    const channelRows = await db
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.type, "direct"))
      .limit(1);
    expect(channelRows.length).toBeGreaterThanOrEqual(1);

    const channelId = channelRows[0]!.id;

    const [conv] = await db
      .insert(conversations)
      .values({ userId: defaultUserId, profileId, isPrivate: true })
      .returning({ id: conversations.id });

    const [session] = await db
      .insert(channelSessions)
      .values({
        channelId,
        platformAddress: `test-${Date.now()}`,
        conversationId: conv!.id,
        status: "active",
        receive: "routed",
      })
      .returning({ id: channelSessions.id });

    const [inbound] = await db
      .insert(inboundMessages)
      .values({
        channelSessionId: session!.id,
        conversationId: conv!.id,
        content: "Hello integration test",
        platformTs: new Date(),
        source: "user",
        batchStatus: "pending",
      })
      .returning({ id: inboundMessages.id });

    await publisher.send(
      buildInboundArrivedEvent({ conversationId: conv!.id, inboundMessageId: inbound!.id }),
    );

    const assistantMsg = await waitForAssistantMessage(conv!.id);
    expect(assistantMsg.content).toBeDefined();

    const allMsgs = await db.select().from(messages).where(eq(messages.conversationId, conv!.id));
    const userMsg = allMsgs.find((r) => r.role === "user");
    expect(userMsg).toBeDefined();
  });

  it("generates and delivers image end-to-end", async () => {
    const defaultUserId = fileDefaultUserId();

    // Direct is the batch channel we test against — Telegram's streaming
    // path is exercised in the unit tests (grammy mocks).
    const [channel] = await db
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.type, "direct"))
      .limit(1);
    if (!channel) throw new Error("seed incomplete");

    const platformAddress = `img-test-${Date.now()}`;
    const [conv] = await db
      .insert(conversations)
      .values({ userId: defaultUserId, profileId, isPrivate: true })
      .returning({ id: conversations.id });

    const [session] = await db
      .insert(channelSessions)
      .values({
        channelId: channel.id,
        platformAddress,
        conversationId: conv!.id,
        status: "active",
        receive: "routed",
      })
      .returning({ id: channelSessions.id });

    // User prompt must match the llmock fixture trigger. Record mode
    // (RECORD=1) captures the LLM round trip; replay uses the saved
    // tool_use { name: "generate_image" } response.
    const [inbound] = await db
      .insert(inboundMessages)
      .values({
        channelSessionId: session!.id,
        conversationId: conv!.id,
        content: "draw me a cat in a hat",
        platformTs: new Date(),
        source: "user",
        batchStatus: "pending",
      })
      .returning({ id: inboundMessages.id });

    await publisher.send(
      buildInboundArrivedEvent({ conversationId: conv!.id, inboundMessageId: inbound!.id }),
    );

    // Response delivered via Direct adapter's batch path — directOutbound
    // event carries base64 image bytes alongside text.
    // Record mode needs more time than replay — real fal call (~3s) + image
    // download (~1s) + two Anthropic round trips. Replay is ~2s total.
    const timeoutMs = process.env.RECORD === "1" ? 60_000 : 30_000;
    const outbound = await waitForOutbound(
      conv!.id,
      (e) => e.platformAddress === platformAddress && !!e.images?.length,
      timeoutMs,
    );

    expect(outbound.content).toBeTruthy();
    expect(outbound.images).toHaveLength(1);
    const img = outbound.images![0]!;
    expect(img.mediaType).toMatch(/^image\//);
    const bytes = Buffer.from(img.data, "base64");
    expect(bytes.length).toBeGreaterThan(0);
  });

  it("voice round-trip: STT inbound → text → TTS outbound", async () => {
    const defaultUserId = fileDefaultUserId();

    const [channel] = await db
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.type, "direct"))
      .limit(1);
    if (!channel) throw new Error("seed incomplete");

    const platformAddress = `voice-test-${Date.now()}`;
    const [conv] = await db
      .insert(conversations)
      .values({
        userId: defaultUserId,
        profileId,
        isPrivate: true,
        // Force voice on regardless of inbound modality detection — the
        // integration test asserts the full TTS path lands a voice payload
        // on directOutbound.
        voiceMode: "always",
      })
      .returning({ id: conversations.id });

    const [session] = await db
      .insert(channelSessions)
      .values({
        channelId: channel.id,
        platformAddress,
        conversationId: conv!.id,
        status: "active",
        receive: "routed",
      })
      .returning({ id: channelSessions.id });

    // Inbound OGG bytes — fed into AttachmentStore so the orchestrator's
    // transcribe-voice step downloads + STT's them via the intercepted
    // OpenAI client.
    const inboundOgg = await loadInboundOgg();
    const { S3Client } = await import("@aws-sdk/client-s3");
    const s3 = new S3Client({
      ...(process.env.S3_ENDPOINT && { endpoint: process.env.S3_ENDPOINT }),
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: expectDefined(process.env.S3_ACCESS_KEY, "S3_ACCESS_KEY"),
        secretAccessKey: expectDefined(process.env.S3_SECRET_KEY, "S3_SECRET_KEY"),
      },
    });
    const attachments = createAttachmentStore(s3, process.env.S3_BUCKET ?? "cogmo-files");
    const path = await attachments.upload(inboundOgg, "audio/ogg", "inbound");
    s3.destroy();

    const [inbound] = await db
      .insert(inboundMessages)
      .values({
        channelSessionId: session!.id,
        conversationId: conv!.id,
        content: [{ type: "voice", path, mediaType: "audio/ogg" }],
        platformTs: new Date(),
        source: "user",
        batchStatus: "pending",
      })
      .returning({ id: inboundMessages.id });

    await publisher.send(
      buildInboundArrivedEvent({ conversationId: conv!.id, inboundMessageId: inbound!.id }),
    );

    const timeoutMs = process.env.RECORD === "1" ? 60_000 : 30_000;
    const outbound = await waitForOutbound(
      conv!.id,
      (e) => e.platformAddress === platformAddress && !!e.voice,
      timeoutMs,
    );

    expect(outbound.voice).toBeDefined();
    expect(outbound.voice!.mediaType).toBe("audio/ogg");
    const audioBytes = Buffer.from(outbound.voice!.data, "base64");
    expect(audioBytes.length).toBeGreaterThan(0);
    // OGG container magic bytes — confirms the interceptor returned the
    // recorded audio fixture rather than e.g. a non-empty error body.
    expect(audioBytes.subarray(0, 4).toString("ascii")).toBe("OggS");

    // The stored user message should be the STT transcript text — voice
    // blocks are substituted to text before persist. In id order: the turn's
    // tool results are later user rows.
    const allMsgs = await db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conv!.id))
      .orderBy(asc(messages.id));
    const userMsg = allMsgs.find((r) => r.role === "user");
    expect(userMsg).toBeDefined();
    expect(typeof userMsg!.content).toBe("string");
    expect((userMsg!.content as string).length).toBeGreaterThan(0);
  });

  it("emits gen_ai chat spans + token metrics through the live pipeline", async () => {
    const defaultUserId = fileDefaultUserId();

    const [channel] = await db
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.type, "direct"))
      .limit(1);
    if (!channel) throw new Error("seed incomplete");

    const [conv] = await db
      .insert(conversations)
      .values({ userId: defaultUserId, profileId, isPrivate: true })
      .returning({ id: conversations.id });

    const [session] = await db
      .insert(channelSessions)
      .values({
        channelId: channel.id,
        platformAddress: `otel-test-${Date.now()}`,
        conversationId: conv!.id,
        status: "active",
        receive: "routed",
      })
      .returning({ id: channelSessions.id });

    const [inbound] = await db
      .insert(inboundMessages)
      .values({
        channelSessionId: session!.id,
        conversationId: conv!.id,
        content: "Hello integration test",
        platformTs: new Date(),
        source: "user",
        batchStatus: "pending",
      })
      .returning({ id: inboundMessages.id });

    await publisher.send(
      buildInboundArrivedEvent({ conversationId: conv!.id, inboundMessageId: inbound!.id }),
    );

    await waitForAssistantMessage(conv!.id);

    const allMetrics = await collectMetricsWhen(otel, [
      "cogmo.agent.iterations",
      "cogmo.llm.tokens",
    ]);

    // `inngest.execution` is opened by Inngest's engine unconditionally via
    // the global tracer; it's the per-function-run span our domain spans
    // parent under. Verifying it appears confirms the engine integration.
    // It ends with the whole invocation, after the turn's metrics are recorded.
    const spans = await collectSpansWhen(otel, "inngest.execution");
    const chatSpans = spans.filter((s) => s.name === "chat");
    expect(chatSpans.length).toBeGreaterThanOrEqual(1);
    const first = chatSpans[0]!;
    expect(first.attributes["gen_ai.operation.name"]).toBe("chat");
    expect(first.attributes["gen_ai.provider.name"]).toBe("anthropic");
    expect(typeof first.attributes["gen_ai.request.model"]).toBe("string");
    expect(typeof first.attributes["gen_ai.usage.input_tokens"]).toBe("number");
    expect(typeof first.attributes["gen_ai.usage.output_tokens"]).toBe("number");

    // Token counter receives input/output data points labeled by model+provider.
    // We assert on shape rather than magnitude — llmock fixture replay returns
    // usage `{0, 0}`, so values land at zero. The contract we care about is
    // "tokens are being recorded with proper labels"; re-record fixtures to
    // verify magnitudes.
    const tokenPoints = pointsFor(allMetrics, "cogmo.llm.tokens");
    const types = new Set(tokenPoints.map((p) => p.attributes.type));
    expect(types).toContain("input");
    expect(types).toContain("output");
    const inputPoint = tokenPoints.find((p) => p.attributes.type === "input");
    expect(inputPoint?.attributes.provider).toBe("anthropic");

    expect(pointsFor(allMetrics, "cogmo.agent.iterations").length).toBeGreaterThanOrEqual(1);
  });
});
