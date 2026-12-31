import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "..";
import { eventMutations, SERIES_SPLIT } from "../schema";
import type { DbTransaction } from "./calendars";

/** A series is split by two requests: the cut names the part, and the part is
 * created later. Between them the server remembers which series it comes from. */
export type SeriesSplit = { actorID: string; partID: string };

/** A split with the calendars its author's client had loaded, if it says so. */
export type SeriesCut = SeriesSplit & { knownCalendars?: string[] };

/** The row shares a table with the answers to keyed requests. Its ID is derived,
 * so that no request, whose key a client picks, ever finds it. */
function rowOf({ actorID, partID }: SeriesSplit) {
  const hex = createHash("sha256").update(JSON.stringify([SERIES_SPLIT, actorID, partID.toLowerCase()])).digest("hex");
  return { actorID, mutationID: [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-") };
}

function isRowOf(split: SeriesSplit) {
  const { actorID, mutationID } = rowOf(split);
  return and(eq(eventMutations.actorID, actorID), eq(eventMutations.mutationID, mutationID), eq(eventMutations.fingerprint, SERIES_SPLIT));
}

/** Call in the transaction that saves the cut. A repeated cut names the part anew. */
export async function recordSeriesSplit(tx: DbTransaction, split: SeriesCut, seriesID: string) {
  const saved = { result: { kind: SERIES_SPLIT, seriesID, knownCalendars: split.knownCalendars }, createdAt: new Date() };
  await tx.insert(eventMutations).values({ ...rowOf(split), fingerprint: SERIES_SPLIT, ...saved })
    .onConflictDoUpdate({ target: [eventMutations.actorID, eventMutations.mutationID], set: saved });
}

/** The series this person cut to make the part, until the part is created. */
export async function getSeriesSplit(split: SeriesSplit) {
  const [row] = await db.select({ result: eventMutations.result }).from(eventMutations).where(isRowOf(split));
  return row && "seriesID" in row.result ? row.result : undefined;
}

/** Call in the transaction that creates the part: a cut serves one create. */
export async function dropSeriesSplit(tx: DbTransaction, split: SeriesSplit) {
  await tx.delete(eventMutations).where(isRowOf(split));
}
