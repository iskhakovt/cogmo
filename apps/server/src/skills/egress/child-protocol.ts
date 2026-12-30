import { z } from "zod";
import {
  FRAME,
  IDENTIFIER,
  isLoggableCode,
  type LoggableError,
  MAX_FRAMES,
} from "../../util/loggable-error.js";
import { BoundSecretSchema } from "../secret-binding.js";
import type { EgressCompletion } from "./audit.js";
import { type EgressSubject, REGISTER_EGRESS_CLASSES, RUN_EGRESS_CLASSES } from "./credential.js";
import { EGRESS_LIMITS_KEYS } from "./pin-tunnel.js";
import type { EgressTarget } from "./policy.js";
import { isEgressRefusal, isRecordedRefusal, type RecordedRefusalReason } from "./reasons.js";
import { EgressBindingsSchema } from "./secret-placement.js";

/**
 * What `cogmo serve` and the egress proxy's process say to each other over
 * IPC, each message parsed by whoever receives it (design/skills-egress.md → Egress
 * proxy → The process).
 */

const PositiveInt = z.number().int().positive();
const Count = z.number().int().nonnegative();
const CallId = Count;

const SubjectSchema = z.discriminatedUnion("class", [
  z.object({ class: z.enum(RUN_EGRESS_CLASSES), runId: z.uuid() }),
  z.object({ class: z.enum(REGISTER_EGRESS_CLASSES), registerSessionId: z.uuid() }),
]) satisfies z.ZodType<EgressSubject>;

const TargetSchema = z.object({
  method: z.string(),
  origin: z.string(),
  path: z.string(),
}) satisfies z.ZodType<EgressTarget>;

const Status = z.number().int();

const CompletionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("forwarded"), status: Status, responseBytes: Count }),
  z.object({
    kind: z.literal("denied"),
    reason: z.literal("blocked_address"),
    status: z.null(),
    responseBytes: Count,
  }),
  z.object({
    kind: z.literal("failed"),
    reason: z.enum(["too_large", "timeout", "upstream_error", "client_aborted"]),
    status: Status.nullable(),
    responseBytes: Count,
  }),
]) satisfies z.ZodType<EgressCompletion>;

const RecordedReasonSchema = z.custom<RecordedRefusalReason>(
  (value) => typeof value === "string" && isEgressRefusal(value) && isRecordedRefusal(value),
);

/** What the proxy asks of `cogmo serve`, which holds the database: admission, bound secrets' values and the audit. */
const EgressCallSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("admit"), subject: SubjectSchema }),
  z.object({
    method: z.literal("begin"),
    subject: SubjectSchema,
    target: TargetSchema,
    requestBytes: Count,
    bindings: EgressBindingsSchema,
  }),
  z.object({
    method: z.literal("complete"),
    rowId: z.string().min(1),
    completion: CompletionSchema,
  }),
  z.object({
    method: z.literal("refused"),
    subject: SubjectSchema,
    target: TargetSchema,
    reason: RecordedReasonSchema,
    bindings: EgressBindingsSchema,
  }),
  z.object({
    method: z.literal("shadowed"),
    subject: SubjectSchema,
    target: TargetSchema,
    bindings: EgressBindingsSchema,
  }),
  z.object({
    method: z.literal("secrets"),
    subject: SubjectSchema,
    names: z.array(z.string().min(1)),
  }),
]);
export type EgressCall = z.infer<typeof EgressCallSchema>;

/** The answer to `admit`; the subject stays the asker's own. */
export const AdmitAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("missing") }),
  z.object({ kind: z.literal("revoked") }),
  z.object({
    kind: z.literal("admitted"),
    allow: z.array(z.string()).readonly(),
    limits: z.enum(EGRESS_LIMITS_KEYS),
    shadow: z.boolean(),
    bound: z.array(BoundSecretSchema).readonly(),
  }),
  z.object({ kind: z.literal("shadow_only"), allow: z.array(z.string()).readonly() }),
]);
export type AdmitAnswer = z.infer<typeof AdmitAnswerSchema>;
/** The answer to `begin`: the row's id. */
export const BeginAnswerSchema = z.string().min(1);
/** The answer to `secrets`: the names that have a value, each with it; null for a run no longer admitted. */
export const SecretsAnswerSchema = z.array(z.tuple([z.string(), z.string()])).nullable();
export type SecretsAnswer = z.infer<typeof SecretsAnswerSchema>;
/** The answer to every other call: that it was done. */
export const DoneAnswerSchema = z.null();

const StartSchema = z.object({
  type: z.literal("start"),
  socketPath: z.string().min(1),
  ca: z.object({ key: z.string().min(1), cert: z.string().min(1) }),
  credentialKey: z.base64(),
  gate: z.object({
    connections: PositiveInt,
    connectionsPerCredential: PositiveInt,
    unauthenticatedMs: PositiveInt,
  }),
  tunnel: z.object({
    limits: z.record(
      z.enum(EGRESS_LIMITS_KEYS),
      z.object({ responseBytes: PositiveInt, connectionMs: PositiveInt }),
    ),
    dnsTimeoutMs: PositiveInt,
    connectTimeoutMs: PositiveInt,
  }),
  /** How long a call may go unanswered. */
  callMs: PositiveInt,
  /** At how many calls unanswered or unsent the next one fails. */
  maxCalls: PositiveInt,
});
export type EgressStart = z.infer<typeof StartSchema>;

/** `cogmo serve` to the proxy's process. */
export const ToEgressChildSchema = z.discriminatedUnion("type", [
  /** The first message, once; answered by `listening`, or by the process's end. */
  StartSchema,
  /** Close the proxy, then exit. */
  z.object({ type: z.literal("stop") }),
  /** `value` is parsed by the call it answers. */
  z.object({ type: z.literal("answer"), id: CallId, value: z.unknown() }),
  /** The call failed; `cogmo serve` logged why. */
  z.object({ type: z.literal("failed"), id: CallId }),
]);
export type ToEgressChild = z.infer<typeof ToEgressChildSchema>;

/** The proxy's process to `cogmo serve`. */
export const FromEgressChildSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("listening") }),
  z.object({ type: z.literal("call"), id: CallId, call: EgressCallSchema }),
]);
export type FromEgressChild = z.infer<typeof FromEgressChildSchema>;

/** What the process logs, each a whole message: a line saying anything else is withheld. */
export const EGRESS_CHILD_MESSAGES = [
  "skills egress proxy crashed",
  "skills egress proxy got a malformed message",
  "skills egress proxy did not start",
  "completing an egress audit row failed",
  "closing an egress proxy that did not start failed",
  "egress request refused: it could not be judged",
  "egress admission failed; refusing the request",
  "recording a refused egress request failed",
  "egress request refused without a row",
  "an egress connection failed to open; dropping it",
] as const;

const Identifier = z.string().regex(IDENTIFIER);

/** The shapes `loggableError` gives its fields. */
const LoggedErrorSchema = z.object({
  name: Identifier,
  type: Identifier.exactOptional(),
  code: z.union([z.string(), z.number()]).refine(isLoggableCode).exactOptional(),
  status: z.number().int().min(100).max(599).exactOptional(),
  constraint: Identifier.exactOptional(),
  frames: z.array(z.string().max(1_000).regex(FRAME)).max(MAX_FRAMES).exactOptional(),
}) satisfies z.ZodType<LoggableError>;

/** A line of the process's own logger, and the fields of it that are logged again. */
export const EgressChildLogSchema = z.object({
  level: z.literal([10, 20, 30, 40, 50, 60]),
  component: z.literal("skills.egress"),
  msg: z.enum(EGRESS_CHILD_MESSAGES),
  err: LoggedErrorSchema.exactOptional(),
  reason: z.string().refine(isEgressRefusal).exactOptional(),
});
