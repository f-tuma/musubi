import { and, eq, isNotNull, lte, gt, sql, type SQLWrapper } from "drizzle-orm";
import { db, user, memberTokens, musubiAccounts } from "..";
import { randomUUID } from "node:crypto";
import { FEDERATED_DOMAIN, isFederatedAddress } from "@musubi/config";
import { MEMBER_TOKEN_TTL_MS } from "@musubi/types";
import type { DbTransaction } from "./calendars";

// Federation (Musubi ↔ Musubi): shadow accounts + member tokens.
// A shadow account is a normal `user` row (isExternal) standing in for someone
// whose real account lives on another Musubi server — so membership, roles and
// event attribution work natively. See apps/api/src/handlers/federation.ts.

/**
 * Create a shadow user. Its `email` is always a placeholder, because that
 * column is the sign-in identity. The unverified profile address is contact
 * data only, and is dropped when it is the address of a local account or on the
 * reserved domain.
 */
export async function createExternalUser(profile: { name: string; email: string; image?: string | null; homeServer: string }) {
  const id = `fed_${randomUUID()}`;
  const [local] = await db.select({ id: user.id }).from(user)
    .where(and(eq(user.isExternal, false), sql`lower(${user.email}) = lower(${profile.email})`)).limit(1);
  const [row] = await db.insert(user).values({
    id,
    name: profile.name,
    email: id + FEDERATED_DOMAIN,
    contactEmail: local || isFederatedAddress(profile.email) ? null : profile.email,
    emailVerified: false,
    image: profile.image ?? null,
    isExternal: true,
    homeServer: profile.homeServer,
  }).returning();
  return row;
}

/** Once a local account verified its address, no shadow account keeps it as contact data. */
export async function releaseContactAddress(userID: string, tx: Pick<DbTransaction, "select" | "update"> = db) {
  const [local] = await tx.select({ email: user.email }).from(user)
    .where(and(eq(user.id, userID), eq(user.emailVerified, true), eq(user.isExternal, false)));
  if (!local) return;
  await tx.update(user).set({ contactEmail: null })
    .where(and(eq(user.isExternal, true), sql`lower(${user.contactEmail}) = lower(${local.email})`));
}

/**
 * The address other calendar members see for this person. Clients require a
 * valid address, so a shadow account without one gets a fixed value that names
 * nobody; its sign-in placeholder is never shown.
 */
export function memberAddress(member: Pick<typeof user.$inferSelect, "email"> & Partial<Pick<typeof user.$inferSelect, "contactEmail" | "isExternal">>) {
  return member.isExternal ? member.contactEmail ?? `unknown${FEDERATED_DOMAIN}` : member.email;
}

/** Replace every prior credential for this shadow user with one fresh token. */
export async function replaceMemberToken(userID: string, tokenHash: string) {
  return db.transaction(async (tx) => {
    await tx.delete(memberTokens).where(eq(memberTokens.userID, userID));
    const [created] = await tx.insert(memberTokens).values({ userID, tokenHash }).returning();
    return created;
  });
}

/**
 * Compare-and-swap rotation. Concurrent clients cannot both exchange the same
 * credential: only the transaction that deletes currentTokenHash may insert.
 */
export async function rotateMemberToken(
  userID: string,
  currentTokenHash: string,
  nextTokenHash: string,
) {
  return db.transaction(async (tx) => {
    const [removed] = await tx.delete(memberTokens)
      .where(and(
        eq(memberTokens.userID, userID),
        eq(memberTokens.tokenHash, currentTokenHash),
      ))
      .returning({ id: memberTokens.id });
    if (!removed) return null;

    // Collapse any legacy multi-token state while the proved credential is
    // being exchanged. New lifecycle permits one active token per shadow.
    await tx.delete(memberTokens).where(eq(memberTokens.userID, userID));
    const [created] = await tx.insert(memberTokens)
      .values({ userID, tokenHash: nextTokenHash })
      .returning();
    return created;
  });
}

/** Resolve a non-expired token hash to its external user, or null. */
export async function getUserByTokenHash(tokenHash: string, now = new Date()) {
  const oldestAccepted = new Date(now.getTime() - MEMBER_TOKEN_TTL_MS);
  const [row] = await db
    .select({ user })
    .from(memberTokens)
    .innerJoin(user, eq(memberTokens.userID, user.id))
    .where(and(
      eq(memberTokens.tokenHash, tokenHash),
      gt(memberTokens.createdAt, oldestAccepted),
      eq(user.isExternal, true),
    ));
  return row?.user ?? null;
}

export async function isExternalUser(userID: string) {
  const [row] = await db.select({ isExternal: user.isExternal }).from(user).where(eq(user.id, userID));
  return row?.isExternal === true;
}

/** Migration 0088 leaves the home server on a member's row it made local, until finishMemberConversions is done with it. */
export const awaitsConversion = () => and(eq(user.isExternal, false), isNotNull(user.homeServer));

/** For work queued for an account's providers: nothing is sent while the account waits, and its conversion drops the queue. */
export const ownerIsConverted = (userID: SQLWrapper) => sql`not exists (
  select 1 from "user" waiting where waiting.id = ${userID} and not waiting.is_external and waiting.home_server is not null)`;

/** Until its conversion is finished, nobody signs in to such an account and none of its sessions works. */
export async function isAwaitingConversion(userID: string) {
  const [row] = await db.select({ id: user.id }).from(user).where(and(eq(user.id, userID), awaitsConversion()));
  return row !== undefined;
}

export async function deleteExpiredMemberTokens(now = new Date()) {
  const cutoff = new Date(now.getTime() - MEMBER_TOKEN_TTL_MS);
  await db.delete(memberTokens).where(lte(memberTokens.createdAt, cutoff));
}

// ── Home side: this user's connections to OTHER Musubi servers ───────────────
// Tokens arrive here already encrypted (AES-GCM at the API layer) so every
// signed-in device can pick the connection up.

export async function getMusubiAccounts(userID: string) {
  return db.select().from(musubiAccounts).where(eq(musubiAccounts.userID, userID));
}

export async function upsertMusubiAccount(userID: string, server: string, remoteUserID: string, encryptedToken: string) {
  await db.insert(musubiAccounts)
    .values({ userID, server, remoteUserID, encryptedToken })
    .onConflictDoUpdate({
      target: [musubiAccounts.userID, musubiAccounts.server],
      set: { remoteUserID, encryptedToken, updatedAt: new Date() },
    });
}

export async function deleteMusubiAccount(userID: string, server: string) {
  await db.delete(musubiAccounts)
    .where(and(eq(musubiAccounts.userID, userID), eq(musubiAccounts.server, server)));
}
