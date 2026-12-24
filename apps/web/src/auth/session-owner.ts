import { ApiError, retryAt } from "~/api/http";
import { authClient, notifyAuthExpired } from "./auth-client";
import { sessionUnknown } from "./session-signal";

/**
 * Whose session a request from this tab would carry. The cookie belongs to the
 * whole browser: another tab can sign out or sign in as somebody else while
 * this one still shows the first person's calendar. That needs the focus, so
 * what the server said holds until this tab loses it.
 */
let confirmed: string | undefined;
/** Counts the moments after which an earlier answer says nothing. */
let turns = 0;

function forget() {
  confirmed = undefined;
  turns += 1;
}

if (typeof window !== "undefined") {
  window.addEventListener("blur", forget);
  window.addEventListener("online", forget);
  document.addEventListener("visibilitychange", forget);
}

export function isSessionOwner(userId: string) {
  return confirmed === userId;
}

/**
 * Ask the server. False means that nothing may be sent for this person now:
 * the session is over or somebody else's. Rejects when the server did not say,
 * with the time it named to come back.
 */
export async function checkSessionOwner(userId: string): Promise<boolean> {
  const turn = turns;
  let comeBackAt: number | undefined;
  let owner: string | undefined;
  try {
    const { data, error } = await authClient.getSession({
      fetchOptions: { onError: ({ response }) => { comeBackAt = retryAt(response); } },
    });
    if (error && error.status !== 401) {
      throw new ApiError("The server did not say whose session this is.", error.status, undefined, undefined, undefined, comeBackAt);
    }
    owner = data?.user.id;
  } catch (error) {
    sessionUnknown();
    throw error;
  }
  if (turn !== turns) return false;
  confirmed = owner;
  if (owner !== userId) notifyAuthExpired();
  return owner === userId;
}
