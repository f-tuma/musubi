import type { GenericEndpointContext } from "better-auth";

/**
 * `ended`: the person, or a change of the account, ended this session.
 * `expired`: it ran out and was only cleaned up.
 * `everywhere`: whatever does not belong to a session still valid is to end,
 * including what is left of sessions whose rows are long gone.
 */
export type SessionEnd =
  | { kind: "ended"; userID: string; sessionID: string }
  | { kind: "expired"; userID: string }
  | { kind: "everywhere"; userID: string };

/**
 * Lets the API end what it still holds for a session once Better Auth has
 * deleted it, without this package depending on the API. Runs after the
 * deletion has committed and does not throw. The answer waits for it.
 */
type SessionEndObserver = (end: SessionEnd) => Promise<void>;
type HookContext = GenericEndpointContext | null | undefined;

let observer: SessionEndObserver | undefined;

export function observeSessionEnd(next: SessionEndObserver) {
  observer = next;
}

export async function sessionDeleted(session: { id: string; userId: string; expiresAt: Date }, ctx: HookContext) {
  const userID = session.userId;
  if (ctx?.path === "/revoke-sessions") return observer?.({ kind: "everywhere", userID });
  // Better Auth also deletes an expired session when it is next read. A sign-out
  // with one is still a sign-out.
  const expired = session.expiresAt <= new Date() && ctx?.path !== "/sign-out";
  await observer?.(expired ? { kind: "expired", userID } : { kind: "ended", userID, sessionID: session.id });
}

/** Every session but the one that goes on; also when none was left to delete. */
export async function everySessionEnded(userID: string) {
  await observer?.({ kind: "everywhere", userID });
}
