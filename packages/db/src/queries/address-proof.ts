import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, ne, notExists, or, sql } from "drizzle-orm";
import {
  account,
  calendarEvents,
  calendarInvites,
  calendarMembers,
  calendars,
  db,
  eventShares,
  memberTokens,
  musubiAccounts,
  pushSubscriptions,
  session,
  user,
  verification,
} from "../index";
import { lockUserLifecycle } from "./calendar-lifecycle";
import { type DbTransaction, isAnyOf } from "./calendars";
import { removeExternalAccountsInTransaction } from "./external";
import { awaitsConversion, releaseContactAddress } from "./federation";

const proofIdentifier = (userID: string) => `address-proof:${userID}`;
/** Longer than a proof can take to commit, short enough to wait out. */
const UNCOMMITTED_PROOF_MS = 60_000;

const secondSignUpIdentifier = (userID: string) => `second-sign-up:${userID}`;
const secondSignUpMailIdentifier = (email: string) => `second-sign-up-mail:${email}`;
/** The row waits for the proof, whenever it comes; expired rows are deleted by Better Auth. */
const SECOND_SIGN_UP_MS = 10 * 365 * 24 * 60 * 60_000;
const SECOND_SIGN_UP_MAIL_MS = 60 * 60_000;

/** The time every API instance agrees on, in whole milliseconds. */
export async function getDatabaseTime(tx: Pick<DbTransaction, "execute"> = db) {
  const { rows } = await tx.execute<{ ms: string }>(sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::text AS ms`);
  return new Date(Number(rows[0].ms));
}

/**
 * Records that the user controls the account's address, once. Whoever used the
 * account until then may be someone else, so in the same transaction it loses
 * every way in and out: provider accounts, sessions, connected calendars and
 * servers, devices, share links, invites to its calendars, invites it made
 * elsewhere, and other members of its calendars. No member from another server
 * keeps the address as contact data. Own calendars, events and memberships stay.
 * So does the password, unless somebody signed up again with this address and
 * another one: then nobody knows which of the two the mailbox's holder chose,
 * and a reset sets a new one. An account whose address is already proved, and a
 * member from another server, is not changed. The provider accounts it deleted
 * come back in `removedAccounts`; `sessionsEnded` says whether a session that
 * still worked ended.
 *
 * `linkLifetimeSeconds` is how long an emailed link stays valid: links issued
 * before the proof are recognisable for that long. With `clearPassword` the old
 * password stops working in the same step: a reset that fails after it leaves an
 * account that nobody but the mailbox's holder can enter. `keepAccountId` is the
 * provider account that proved the address: it stays, and without it nothing is
 * proved.
 */
export async function proveUserAddress(
  userID: string, linkLifetimeSeconds: number, { clearPassword = false, keepAccountId }: { clearPassword?: boolean; keepAccountId?: string } = {},
) {
  const result = await db.transaction(async (tx) => {
    await lockUserLifecycle(tx, [userID], "exclusive");
    const [current] = await tx.select({ email: user.email, emailVerified: user.emailVerified, isExternal: user.isExternal })
      .from(user).where(eq(user.id, userID)).for("update");
    const unchanged = { proved: false, passwordEnded: false, sessionsEnded: false, removedAccounts: [] };
    if (!current || current.emailVerified || current.isExternal) return unchanged;
    if (keepAccountId) {
      const [kept] = await tx.select({ id: account.id }).from(account).where(and(eq(account.id, keepAccountId), eq(account.userId, userID)));
      if (!kept) return unchanged;
    }
    // Returned as stored, so that the caller can withdraw Musubi's access at
    // the providers once this has committed.
    const { removedAccounts, sessions } = await endEarlierAccess(tx, userID, { keepSignIn: false, keepAccountId });

    const now = (await getDatabaseTime(tx)).getTime();
    const [second] = await tx.delete(verification).where(eq(verification.identifier, secondSignUpIdentifier(userID)))
      .returning({ email: verification.value });
    const contested = second?.email === current.email;
    const ended = clearPassword || contested
      ? await tx.update(account).set({ password: null })
        .where(and(eq(account.userId, userID), isNotNull(account.password))).returning({ id: account.id })
      : [];

    // A request can start while this is not committed yet and still see the old
    // account. Until the commit is known the proof is dated ahead of all of them.
    await tx.insert(verification).values({
      id: randomUUID(),
      identifier: proofIdentifier(userID),
      value: new Date(now + UNCOMMITTED_PROOF_MS).toISOString(),
      expiresAt: new Date(now + linkLifetimeSeconds * 1000),
    });
    await tx.update(user).set({ emailVerified: true }).where(eq(user.id, userID));
    await releaseContactAddress(userID, tx);
    return {
      proved: true, passwordEnded: ended.length > 0, sessionsEnded: sessions.some(({ expiresAt }) => expiresAt.getTime() > now), removedAccounts,
    };
  });
  if (result.proved) {
    await db.update(verification).set({ value: (await getDatabaseTime()).toISOString() })
      .where(eq(verification.identifier, proofIdentifier(userID)));
  }
  return result;
}

/**
 * Finishes the accounts that migration 0088 made local: each loses the same
 * access as at a proof of the address, but keeps its provider accounts and
 * sessions, because they are how the person signs in. Runs while the server
 * serves; an account stays locked until its turn is over. The quick part comes
 * first for all of them, so that other people's access ends without waiting for
 * a large account or one that fails later. Each part of an account is one
 * transaction, so a stop at any moment leaves the rest for the next run, and a
 * converted account is never converted again. One that fails stays locked, is
 * given to `onFailure` and does not hold up the others.
 */
export async function finishMemberConversions(onFailure: (userID: string, error: unknown) => void) {
  const waiting = await db.select({ id: user.id }).from(user).where(awaitsConversion());
  let failed = 0;
  /** The accounts whose `step` was done. */
  const each = async (ids: string[], step: (tx: DbTransaction, id: string) => Promise<void>) => {
    const done: string[] = [];
    for (const id of ids) {
      try {
        if (await convertWaiting(id, step)) done.push(id);
      } catch (error) {
        failed += 1;
        onFailure(id, error);
      }
    }
    return done;
  };
  const closed = await each(waiting.map(({ id }) => id), withdrawSharing);
  const finished = await each(closed, async (tx, id) => {
    await endEarlierAccess(tx, id, { keepSignIn: true });
    await tx.delete(memberTokens).where(eq(memberTokens.userID, id));
    await tx.update(user).set({ homeServer: null }).where(eq(user.id, id));
  });
  return { finished: finished.length, failed };
}

/** False when the account no longer waits: it was deleted meanwhile. */
function convertWaiting(id: string, step: (tx: DbTransaction, id: string) => Promise<void>) {
  return db.transaction(async (tx) => {
    await lockUserLifecycle(tx, [id], "exclusive");
    const [current] = await tx.select({ id: user.id }).from(user).where(and(eq(user.id, id), awaitsConversion())).for("update");
    if (!current) return false;
    await step(tx, id);
    return true;
  });
}

/**
 * When the address was proved, for as long as an older emailed link could still
 * be valid. Whatever began before this time may rest on the account as it was.
 * `at` is in database time; `ageMs` can be compared with an age by another clock.
 */
export async function getRecentAddressProof(userID: string) {
  const [row] = await db.select({ provedAt: verification.value, expiresAt: verification.expiresAt }).from(verification)
    .where(eq(verification.identifier, proofIdentifier(userID)));
  if (!row) return null;
  const now = await getDatabaseTime();
  if (row.expiresAt <= now) return null;
  const at = new Date(row.provedAt);
  return { at, ageMs: now.getTime() - at.getTime() };
}

/**
 * Somebody signed up with the address of an account that never proved it. With
 * `otherPassword` the proof of this address, however late, ends the account's
 * password. With `mail` the result is the address to tell, at most once an hour;
 * `forgetSecondSignUpMail` gives the turn back when sending fails.
 */
export async function noteSecondSignUp(userID: string, { otherPassword, mail }: { otherPassword: boolean; mail: boolean }) {
  return db.transaction(async (tx) => {
    // The lock puts this before or after a proof, and one attempt after another.
    const [current] = await tx.select({ email: user.email, emailVerified: user.emailVerified, isExternal: user.isExternal })
      .from(user).where(eq(user.id, userID)).for("no key update");
    if (!current || current.emailVerified || current.isExternal) return null;
    const now = await getDatabaseTime(tx);
    const remember = async (identifier: string, lifetimeMs: number) => {
      await tx.delete(verification).where(eq(verification.identifier, identifier));
      await tx.insert(verification).values({
        id: randomUUID(), identifier, value: current.email, expiresAt: new Date(now.getTime() + lifetimeMs),
      });
    };
    if (otherPassword) await remember(secondSignUpIdentifier(userID), SECOND_SIGN_UP_MS);
    if (!mail) return null;
    const mailIdentifier = secondSignUpMailIdentifier(current.email);
    const [told] = await tx.select({ expiresAt: verification.expiresAt }).from(verification)
      .where(eq(verification.identifier, mailIdentifier));
    if (told && told.expiresAt > now) return null;
    await remember(mailIdentifier, SECOND_SIGN_UP_MAIL_MS);
    return current.email;
  });
}

export async function forgetSecondSignUpMail(email: string) {
  await db.delete(verification).where(eq(verification.identifier, secondSignUpMailIdentifier(email)));
}

/** Call after deleting the user's row: that waits for a sign-up being noted, so none is left behind. */
export async function forgetSecondSignUp(tx: DbTransaction, userID: string) {
  await tx.delete(verification).where(eq(verification.identifier, secondSignUpIdentifier(userID)));
}

/**
 * Everything an account was given or gave out before its address was proved.
 * Answers with the sessions and provider accounts it deleted, as they were stored: none with
 * `keepSignIn`, which keeps them and their grants, and never `keepAccountId`.
 */
async function endEarlierAccess(tx: DbTransaction, userID: string, { keepSignIn, keepAccountId }: { keepSignIn: boolean; keepAccountId?: string }) {
  await removeExternalAccountsInTransaction(tx, userID);
  const removedAccounts = keepSignIn ? [] : await tx.delete(account)
    .where(and(eq(account.userId, userID), ne(account.providerId, "credential"), keepAccountId ? ne(account.id, keepAccountId) : undefined))
    .returning({ providerId: account.providerId, accountId: account.accountId, refreshToken: account.refreshToken, refreshTokenIssuedTo: account.refreshTokenIssuedTo, accessToken: account.accessToken });
  const sessions = keepSignIn ? [] : await tx.delete(session).where(eq(session.userId, userID)).returning({ expiresAt: session.expiresAt });
  await tx.delete(musubiAccounts).where(eq(musubiAccounts.userID, userID));
  await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userID, userID));
  await withdrawSharing(tx, userID);
  return { removedAccounts, sessions };
}

async function withdrawSharing(tx: DbTransaction, userID: string) {
  const ownCalendars = tx.select({ id: calendars.id }).from(calendars).where(eq(calendars.creatorID, userID));
  await tx.delete(eventShares).where(eq(eventShares.createdBy, userID));
  await tx.delete(eventShares).where(inArray(eventShares.eventID,
    tx.select({ id: calendarEvents.eventID }).from(calendarEvents).where(inArray(calendarEvents.calendarID, ownCalendars))));
  // Invites go before members: accepting one holds its row until the new member
  // is stored, so no member can appear after the members are removed.
  await tx.delete(calendarInvites).where(or(
    inArray(calendarInvites.calendarID, ownCalendars), eq(calendarInvites.createdBy, userID)));
  const removed = await tx.delete(calendarMembers)
    .where(and(inArray(calendarMembers.calendarID, ownCalendars), ne(calendarMembers.userID, userID)))
    .returning({ userID: calendarMembers.userID });
  if (!removed.length) return;
  // A member from another server left without any calendar loses its token, as
  // when an owner removes it.
  await tx.delete(memberTokens).where(and(
    isAnyOf(memberTokens.userID, new Set(removed.map((member) => member.userID))),
    notExists(tx.select({ id: calendarMembers.calendarID }).from(calendarMembers)
      .where(eq(calendarMembers.userID, memberTokens.userID))),
  ));
}
