import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, user, verification } from "../index";
import { getDatabaseTime } from "./address-proof";
import type { DbTransaction } from "./calendars";

const returnIdentifier = (userID: string) => `link-return:${userID}`;
// The value is the hash of the claim, a dot and what the claim opens. Nothing
// follows the dot once the claim was used.
const SEPARATOR = ".";

/**
 * Keeps the provider's answer to a connection that `userID` started until that
 * user's app collects it. A user has one at a time: a newer one replaces it.
 * False when the user no longer exists.
 */
export async function keepLinkReturn(userID: string, { claimHash, sealed, seconds }: { claimHash: string; sealed: string; seconds: number }) {
  return db.transaction(async (tx) => {
    // The lock orders two answers for one user, so only the later one stays.
    const [owner] = await tx.select({ id: user.id }).from(user).where(eq(user.id, userID)).for("no key update");
    if (!owner) return false;
    await tx.delete(verification).where(eq(verification.identifier, returnIdentifier(userID)));
    const expiresAt = new Date((await getDatabaseTime(tx)).getTime() + seconds * 1000);
    await tx.insert(verification).values({
      id: randomUUID(), identifier: returnIdentifier(userID), value: `${claimHash}${SEPARATOR}${sealed}`, expiresAt,
    });
    return true;
  });
}

/**
 * Collects what `keepLinkReturn` kept, once. A used claim stays known until it
 * would have expired, because the app keeps sending it for that long. A claim
 * that `mayTake` refuses is not used up: whoever may take it still can.
 */
export async function takeLinkReturn(
  userID: string, claimHash: string, mayTake: (sealed: string) => Promise<boolean>,
): Promise<{ sealed: string } | "used" | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(verification)
      .where(eq(verification.identifier, returnIdentifier(userID))).for("update");
    if (!row || row.expiresAt <= await getDatabaseTime(tx)) return null;
    const [hash, sealed] = row.value.split(SEPARATOR);
    if (hash !== claimHash) return null;
    if (!sealed) return "used";
    if (!await mayTake(sealed)) return null;
    await tx.update(verification).set({ value: `${claimHash}${SEPARATOR}` }).where(eq(verification.id, row.id));
    return { sealed };
  });
}

/** Call after deleting the user's row: that waits for a return being kept, so none is left behind. */
export async function forgetLinkReturn(tx: DbTransaction, userID: string) {
  await tx.delete(verification).where(eq(verification.identifier, returnIdentifier(userID)));
}
