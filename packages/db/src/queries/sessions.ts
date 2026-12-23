import { inArray, lt } from "drizzle-orm";
import { db, pushSubscriptions, session } from "..";

/** Reminders outlive a session that only expired; see `push_subscriptions.session_id`. */
export async function deleteExpiredSessions() {
  await db.transaction(async (tx) => {
    const expired = await tx.delete(session).where(lt(session.expiresAt, new Date())).returning({ id: session.id });
    if (expired.length) await tx.update(pushSubscriptions).set({ sessionID: null }).where(inArray(pushSubscriptions.sessionID, expired.map(({ id }) => id)));
  });
}
