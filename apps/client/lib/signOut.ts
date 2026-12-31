import { resetEventModalSnapshots } from "@/store/useEventDetailStore";
import { GoogleSignin } from "@react-native-google-signin/google-signin";
import { router } from "expo-router";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useEventsStore } from "@/store/useEventsStore";
import { cacheClearAll } from "@/services/eventsCache";
import { clearAllEventNotifications } from "@/services/notifications";
import { resetOnboardingRoute } from "@/lib/onboardingState";
import { clearAgendaWidget } from "@/services/agendaWidget";
import { resetSettingsSync } from "@/services/settingsSync";
import { showToast } from "@/components/ui/Toast";
import { mayBeSaved } from "@musubi/calendar/text";
import { chooseOption } from "@/lib/confirm";
import { changeCount, endChanges, holdChanges, sendChanges, setChangeOwner, unsavedChanges } from "@/services/changes";
import { resetFederatedAccounts } from "@/services/federation";

// THE local cleanup — sign-out, session expiry, a server switch and another
// account all route through here so no path forgets a step: stores → launcher
// widget → SQLite mirror → scheduled notifications. Unsaved changes are not
// part of it: who leaves decides about them, and an expired session keeps them.
export async function resetLocalAccountState(options: { requireNotificationCancellation?: boolean } = {}) {
  resetSettingsSync();
  await resetFederatedAccounts();
  useCalendarsStore.getState().loadCalendars([]);
  resetEventModalSnapshots();
  useEventsStore.getState().resetEvents();
  resetOnboardingRoute();
  await clearAgendaWidget();
  await cacheClearAll();
  await clearAllEventNotifications({ requireCancellation: options.requireNotificationCancellation });
}

type AuthClient = {
  /** Empty when this phone holds no session. */
  getCookie: () => Promise<string> | string;
  signOut: (options: { fetchOptions: { onRequest: () => Promise<void> } }) => Promise<{ error: unknown }>;
};

/**
 * The phone forgets its session before it tells the server, so without a
 * network the person is signed out here all the same. `leave` runs as soon as
 * that is so: the answer can take long, and somebody may sign in meanwhile.
 */
async function endSession(authClient: AuthClient, leave: () => Promise<void>): Promise<"everywhere" | "here" | "not"> {
  let left: Promise<void> | undefined;
  const forgotten = async () => {
    if (left || await authClient.getCookie()) return;
    left = leave();
    left.catch(() => {}); // Awaited below, after the request.
  };
  let told = false;
  try {
    const { error } = await authClient.signOut({ fetchOptions: { onRequest: forgotten } });
    told = !error;
    if (error) console.warn("The server did not end the session:", error);
  } catch (error) {
    console.warn("The server was not told about the sign-out:", error);
  }
  await forgotten();
  if (!left) return "not";
  await left;
  return told ? "everywhere" : "here";
}

async function leaveAccount() {
  await resetLocalAccountState();
  // Clear the natively-cached Google account so the next sign-in shows the
  // account picker again instead of silently reusing the last account.
  try {
    await GoogleSignin.signOut();
  } catch {
    /* not signed in via Google */
  }
  // Settings lies over the spaces; they must not stay under the welcome screen.
  if (router.canDismiss()) router.dismissAll();
  router.replace("/(auth)/welcome");
}

/** Nobody decided to leave, so what is not saved stays for the same person. */
export async function recoverExpiredSession(authClient: AuthClient) {
  setChangeOwner(null);
  if (await endSession(authClient, leaveAccount) !== "not") return;
  await resetLocalAccountState();
  throw new Error("The phone still holds the expired session.");
}

const LISTED_TITLES = 5;

function unsavedText({ asked, count, titles }: ReturnType<typeof unsavedChanges>) {
  const more = titles.length - LISTED_TITLES;
  const listed = titles.slice(0, LISTED_TITLES).map((title) => `“${title}”`).join(", ");
  const which = listed && `: ${listed}${more > 0 ? ` and ${more} more` : ""}`;
  return `${changeCount(count)} ${count === 1 ? "is" : "are"} not ${asked ? "confirmed" : "saved"} yet${which}.${mayBeSaved(asked, count)}`;
}

let asking = false;

/** Asks until nothing is unsaved or the person has decided. "discard": the unsaved changes are to end. */
async function askToLeave(title: string, leave: string): Promise<"discard" | "leave" | "stay"> {
  if (asking) return "stay";
  asking = true;
  try {
    for (let unsaved = unsavedChanges(); unsaved.count; unsaved = unsavedChanges()) {
      const choice = await new Promise<"discard" | "send" | "stay">((resolve) => chooseOption(title, unsavedText(unsaved), [
        ...(unsaved.sendable ? [{ label: "Send now", onPress: () => resolve("send") }] : []),
        { destructive: true, label: leave, onPress: () => resolve("discard") },
      ], false, () => resolve("stay")));
      if (choice !== "send") return choice;
      showToast({ message: "Sending…" });
      if (!await sendChanges()) return "stay";
    }
    return "leave";
  } finally {
    asking = false;
  }
}

/** False when the disk did not let go of them. */
function discardChanges() {
  try {
    endChanges();
    return true;
  } catch (error) {
    console.error("Unsaved changes could not be discarded:", error);
    return false;
  }
}

/** Resolves with whether to leave. Unsaved changes end only when the person says so. */
export async function confirmLeaving(title: string, leave: string): Promise<boolean> {
  const choice = await askToLeave(title, leave);
  if (choice !== "discard") return choice === "leave";
  if (discardChanges()) return true;
  showToast({ message: "This phone could not discard the changes, so they are still here. Try again." });
  return false;
}

let signingOut = false;

/** Sign-out that the person asked for. Unsaved changes end after the session, so none is lost to a failed sign-out. */
export async function requestSignOut(authClient: AuthClient) {
  if (signingOut) return;
  signingOut = true;
  try {
    const choice = await askToLeave("Sign out?", "Sign out and discard");
    if (choice === "stay") return;
    const goOn = holdChanges();
    let kept = false;
    const ended = await endSession(authClient, () => {
      if (choice === "discard") kept = !discardChanges();
      return leaveAccount();
    });
    if (ended === "not") {
      goOn();
      showToast({ message: "This phone could not sign you out. Restart the app and try again." });
    } else if (kept) showToast({ message: "Signed out, but this phone could not discard the changes. Discard them here." });
    else if (ended === "here") showToast({ message: "Signed out on this phone only. The server could not be reached." });
  } finally {
    signingOut = false;
  }
}

// ── Session expiry hand-off ───────────────────────────────────────────────────
// services/api.ts can't reach authClient/router hooks, so it just *notifies*;
// the signed-in layout registers the actual handler. Fires once per session —
// a burst of parallel 401s runs the recovery a single time.

let expiredHandler: (() => void) | null = null;
let fired = false;

export function onSessionExpired(handler: () => void) {
  expiredHandler = handler;
  fired = false; // new registration = new session, re-arm
  return () => {
    if (expiredHandler === handler) expiredHandler = null;
  };
}

export function notifySessionExpired() {
  if (fired || !expiredHandler) return;
  fired = true;
  expiredHandler();
}
