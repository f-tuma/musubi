import { notifyAuthExpired } from "./auth-client";

type Listener = (userId: string, wasUnknown: boolean) => void;

const listeners = new Set<Listener>();
/** The last check got no answer, so nobody knows whether the session goes on. */
let unknown = false;
/** A check that an answer asked for is on its way. */
let asking = false;

/** The server did not say whether the session is over. */
export function sessionUnknown() {
  unknown = true;
  asking = false;
}

/** The server named the person whose session this is. */
export function sessionConfirmed(userId: string) {
  const wasUnknown = unknown;
  unknown = false;
  asking = false;
  for (const listener of listeners) listener(userId, wasUnknown);
}

/** The server took a signed-in request: a check that got no answer gets one now. */
export function signedInAnswer() {
  if (!unknown || asking) return;
  asking = true;
  notifyAuthExpired();
}

/**
 * Hears who is signed in each time the server says it. `wasUnknown` tells that
 * the check before got no answer.
 */
export function onSessionConfirmed(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
