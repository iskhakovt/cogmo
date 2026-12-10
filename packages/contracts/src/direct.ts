import { z } from "zod";

/**
 * What `GET /api/direct/messages/{inboundMessageId}` answers for an accepted
 * message, read from its inbound row and the turns that held it
 * (design/transport/direct-ingress.md → Status):
 *
 * - `pending`: no turn has taken it yet.
 * - `running`: a turn holds it.
 * - `answered`: its turn completed with the reply `messageId`, whose prose is
 *   `text` (empty for a reply of images only).
 * - `failed`: the newest turn that held it failed; the next wake retries it,
 *   so this is not terminal.
 */
export const DirectStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("running") }),
  z.object({ state: z.literal("answered"), messageId: z.string(), text: z.string() }),
  z.object({
    state: z.literal("failed"),
    failureKind: z.enum(["internal", "abandoned", "rows_deleted"]),
  }),
]);
export type DirectStatus = z.infer<typeof DirectStatusSchema>;
