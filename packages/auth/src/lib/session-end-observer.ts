/**
 * Lets the API end what it still holds open for a session once Better Auth has
 * deleted it, without this package depending on the API. Runs after the
 * deletion has committed; it returns at once and does not throw.
 */
type SessionEndObserver = (userID: string) => void;

let observer: SessionEndObserver | undefined;

export function observeSessionEnd(next: SessionEndObserver) {
  observer = next;
}

export const sessionEndObserver = (): SessionEndObserver | undefined => observer;
