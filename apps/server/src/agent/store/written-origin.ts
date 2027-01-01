import { eq } from "drizzle-orm";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { recordedOrigin, speakerOrigin } from "../memory-tags.js";
import { conversations, profiles } from "./schema.js";

/** Whose words a row its profile writes now holds, as the row records it. */
export async function writtenOrigin(
  tx: Transaction,
  row: { conversationId: string; profileId: string },
): Promise<string | null> {
  const { conversationUserId, ...profile } = single(
    await tx
      .select({
        conversationUserId: conversations.userId,
        userId: profiles.userId,
        profileClass: profiles.profileClass,
      })
      .from(conversations)
      .innerJoin(profiles, eq(profiles.id, row.profileId))
      .where(eq(conversations.id, row.conversationId)),
  );
  return recordedOrigin(speakerOrigin(profile, conversationUserId));
}
