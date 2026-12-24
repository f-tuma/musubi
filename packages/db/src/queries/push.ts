import { and, eq, gt, inArray, isNotNull, lt, not, notExists } from "drizzle-orm";
import { db, dispatchCursors, pushSubscriptions, session, user } from "..";
import { awaitsConversion } from "./federation";

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;

/**
 * Remember a browser that agreed to be pushed to.
 *
 * Upsert on the endpoint, not insert: a browser that re-subscribes hands back
 * the endpoint it already had, and rotating its keys is a normal thing for it
 * to do. Re-granting permission must not leave two rows racing to deliver the
 * same reminder.
 *
 * The endpoint moves to whoever last proved they hold it — a shared computer
 * where a second person signs in and subscribes should push to them, not go on
 * announcing the first person's meetings.
 */
export async function savePushSubscription(input: {
  auth: string;
  endpoint: string;
  p256dh: string;
  /** Null for a caller without a session: a member from another server. */
  sessionID: string | null;
  userID: string;
}) {
  await db
    .insert(pushSubscriptions)
    .values(input)
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        auth: input.auth,
        lastSeenAt: new Date(),
        p256dh: input.p256dh,
        sessionID: input.sessionID,
        userID: input.userID,
      },
    });
}

/**
 * What sessions that were ended on purpose had registered: they are gone while
 * the subscription still names them. That is part of ending the session, so it
 * holds after any failure or restart. Goes before every dispatch.
 */
export async function deletePushSubscriptionsOfEndedSessions() {
  await db.delete(pushSubscriptions).where(and(
    isNotNull(pushSubscriptions.sessionID),
    notExists(db.select({ id: session.id }).from(session).where(eq(session.id, pushSubscriptions.sessionID))),
  ));
}

/**
 * Everything of the user that no valid session stands behind, including what
 * expired sessions left. Goes before a change that ends every other session, so
 * that a failure here stops the change instead of leaving them behind.
 */
export async function deletePushSubscriptionsWithoutSession(userID: string) {
  await db.delete(pushSubscriptions).where(and(
    eq(pushSubscriptions.userID, userID),
    notExists(db.select({ id: session.id }).from(session).where(and(
      eq(session.id, pushSubscriptions.sessionID), gt(session.expiresAt, new Date())))),
  ));
}

/** Goes before an expired session is deleted: its reminders go on without it. */
export async function keepPushSubscriptionsOfExpiredSession(sessionID: string) {
  await db.update(pushSubscriptions).set({ sessionID: null }).where(eq(pushSubscriptions.sessionID, sessionID));
}

/** Unsubscribe. Scoped to the caller so one account cannot drop another's. */
export async function deletePushSubscription(userID: string, endpoint: string) {
  await db
    .delete(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.userID, userID),
        eq(pushSubscriptions.endpoint, endpoint),
      ),
    );
}

/**
 * Endpoints the push service has told us are gone (404/410).
 *
 * By endpoint rather than by user: the same dead endpoint can only belong to
 * one row, and the send loop knows the endpoint, not who it was for.
 */
export async function deletePushSubscriptionsByEndpoint(endpoints: string[]) {
  if (endpoints.length === 0) return;
  await db
    .delete(pushSubscriptions)
    .where(inArray(pushSubscriptions.endpoint, endpoints));
}

export async function markPushSubscriptionsSeen(endpoints: string[]) {
  if (endpoints.length === 0) return;
  await db
    .update(pushSubscriptions)
    .set({ lastSeenAt: new Date() })
    .where(inArray(pushSubscriptions.endpoint, endpoints));
}

/**
 * Every subscription, grouped by the person it belongs to.
 *
 * The dispatcher works user by user — reminder rules, calendars and events are
 * all per person — so it needs the list in that shape, and only for people who
 * have somewhere to be pushed to. The devices of an account that still waits for
 * its conversion are left out, because the conversion removes them.
 */
export async function getPushSubscriptionsByUser() {
  const rows = await db
    .select({
      auth: pushSubscriptions.auth,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      userID: pushSubscriptions.userID,
    })
    .from(pushSubscriptions)
    .innerJoin(user, eq(user.id, pushSubscriptions.userID))
    .where(not(awaitsConversion()!))
    .orderBy(pushSubscriptions.userID);

  const byUser = new Map<string, typeof rows>();
  for (const row of rows) {
    const existing = byUser.get(row.userID);
    if (existing) existing.push(row);
    else byUser.set(row.userID, [row]);
  }
  return byUser;
}

/**
 * The subscriptions this server holds for one person.
 *
 * For answering "does the server still know about this browser?" — the question
 * nothing could ask before. The server drops a subscription silently when a
 * push comes back 410, and the browser keeps its own object either way, so the
 * two can disagree with nobody the wiser.
 *
 * `lastSeenAt` is the other half of the answer: a row that exists but has not
 * been delivered to in weeks is a different problem from one that is missing.
 */
export async function listPushSubscriptions(userID: string) {
  return db
    .select({
      endpoint: pushSubscriptions.endpoint,
      lastSeenAt: pushSubscriptions.lastSeenAt,
    })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userID, userID))
    .orderBy(pushSubscriptions.createdAt);
}

/**
 * How far the reminder dispatcher has already looked.
 *
 * One cursor for the whole server, not one per user: it answers "which slice of
 * time has been dispatched", which is the same question whoever is asking. Kept
 * in its own table so it survives a restart — without it a bounce would either
 * re-send the last window or skip it.
 */
export async function getDispatchCursor(name: string): Promise<Date | null> {
  const [row] = await db
    .select({ value: dispatchCursors.value })
    .from(dispatchCursors)
    .where(eq(dispatchCursors.name, name));
  return row?.value ?? null;
}

export async function setDispatchCursor(name: string, at: Date) {
  await db
    .insert(dispatchCursors)
    .values({ name, value: at })
    .onConflictDoUpdate({ target: dispatchCursors.name, set: { value: at } });
}

/**
 * Moves the cursor forward to `at`, once: of all callers, in any process, only
 * one gets true for the same or an earlier moment.
 */
export async function claimDispatchCursor(name: string, at: Date): Promise<boolean> {
  const claimed = await db
    .insert(dispatchCursors)
    .values({ name, value: at })
    .onConflictDoUpdate({ target: dispatchCursors.name, set: { value: at }, setWhere: lt(dispatchCursors.value, at) })
    .returning({ name: dispatchCursors.name });
  return claimed.length > 0;
}
