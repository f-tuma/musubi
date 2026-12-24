import { readServerTime, writeServerTime } from "./changesFile";

/** Closer than this, two times of the server are the same: the disk is not written at every refresh. */
const SAME_TIME_MS = 3_600_000;

/** The newest time that a server named, also when the disk did not take it. */
let newest: Readonly<{ at: Date; owner: string }> | undefined;

/** The newest time that the server of this account named. */
export function knownServerTime(owner: string): Date | null {
  if (newest?.owner === owner) return newest.at;
  const at = readServerTime(owner);
  return at ? new Date(at) : null;
}

export function keepServerTime(owner: string, at: Date) {
  if (Number.isNaN(at.getTime())) return;
  // A change is stored with the time that the disk knows, and that may only be
  // too early: it then looks older than it is, and is looked up before it is made again.
  newest = { at, owner };
  try {
    const known = readServerTime(owner);
    if (!known || Math.abs(at.getTime() - Date.parse(known)) > SAME_TIME_MS) writeServerTime(owner, at.toISOString());
  } catch (error) {
    console.warn("The time of the server could not be stored:", error);
  }
}
