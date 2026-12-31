import { and, count, eq, isNotNull, isNull } from "drizzle-orm";
import { db } from "..";
import { coreTenants, user } from "../schema";
import type { DbTransaction } from "./calendars";

/** The person's tenant in the core, or undefined before the first need. */
export async function getCoreTenant(userID: string) {
  const [row] = await db.select().from(coreTenants).where(eq(coreTenants.userID, userID));
  return row;
}

/**
 * Records a tenant the core has just created. It is the person's unless they
 * have one already or their account is gone; then nobody owns it and it waits
 * for its deletion. Returns the person's tenant, undefined without the account.
 */
export async function recordCoreTenant(tenantID: string, userID: string) {
  return db.transaction(async (tx) => {
    // The lock on the person's row holds back a second creation and the
    // deletion of the account until this one is recorded.
    const [person] = await tx.select({ id: user.id }).from(user).where(eq(user.id, userID)).for("no key update");
    const [existing] = await tx.select().from(coreTenants).where(eq(coreTenants.userID, userID));
    const [recorded] = await tx.insert(coreTenants)
      .values({ tenantID, userID: person && !existing ? userID : null }).returning();
    return existing ?? (person ? recorded : undefined);
  });
}

/** Stores the sealed key of a tenant that still belongs to a person and has none. */
export async function setCoreTenantKey(tenantID: string, sealedKey: string) {
  const [row] = await db.update(coreTenants).set({ sealedKey })
    .where(and(eq(coreTenants.tenantID, tenantID), isNotNull(coreTenants.userID), isNull(coreTenants.sealedKey))).returning();
  return row;
}

/** Takes the tenant from the person; from here on it waits for its deletion. */
export async function releaseCoreTenant(userID: string) {
  const [row] = await db.update(coreTenants).set({ userID: null, sealedKey: null })
    .where(eq(coreTenants.userID, userID)).returning({ tenantID: coreTenants.tenantID });
  return row?.tenantID;
}

export async function listCoreTenantsAwaitingDeletion() {
  const rows = await db.select({ tenantID: coreTenants.tenantID }).from(coreTenants)
    .where(isNull(coreTenants.userID)).orderBy(coreTenants.createdAt);
  return rows.map((row) => row.tenantID);
}

export async function countCoreTenantsAwaitingDeletion() {
  const [row] = await db.select({ value: count() }).from(coreTenants).where(isNull(coreTenants.userID));
  return row.value;
}

/** The core has confirmed that the tenant is gone. */
export async function forgetCoreTenant(tenantID: string) {
  await db.delete(coreTenants).where(and(eq(coreTenants.tenantID, tenantID), isNull(coreTenants.userID)));
}

/** People whose tenant has a key, for reading their change feeds. */
export async function listCoreTenantOwners() {
  const rows = await db.select({ userID: coreTenants.userID }).from(coreTenants)
    .where(and(isNotNull(coreTenants.userID), isNotNull(coreTenants.sealedKey)));
  return rows.flatMap((row) => row.userID ?? []);
}

/**
 * Moves the place in the tenant's feed together with what `save` writes, or
 * neither. False when the tenant is no longer the person's or its place is not
 * `from`: then nothing is saved. The lock on the row makes the end of the
 * tenant wait for `save`.
 */
export async function moveCoreFeed(
  place: { tenantID: string; userID: string; from: number | null; to: number | null },
  save?: (tx: DbTransaction) => Promise<void>,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(coreTenants)
      .where(and(eq(coreTenants.tenantID, place.tenantID), eq(coreTenants.userID, place.userID))).for("update");
    if (!row || row.feedCursor !== place.from) return false;
    await save?.(tx);
    await tx.update(coreTenants).set({ feedCursor: place.to }).where(eq(coreTenants.tenantID, place.tenantID));
    return true;
  });
}
