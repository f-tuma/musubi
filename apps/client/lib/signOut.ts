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
import { changeCount, endChanges, sendChanges, setChangeOwner, unsavedChanges } from "@/services/changes";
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
  signOut: () => Promise<{ error: unknown }>;
};

/**
 * The phone forgets its session before it tells the server, so without a
 * network the person is signed out here all the same.
 */
async function endSession(authClient: AuthClient): Promise<"everywhere" | "here" | "not"> {
  try {
    const { error } = await authClient.signOut();
    if (!error) return "everywhere";
    console.warn("The server did not end the session:", error);
  } catch (error) {
    console.warn("The server was not told about the sign-out:", error);
  }
  return await authClient.getCookie() ? "not" : "here";
}

async function signOutAndReset(authClient: AuthClient) {
  await resetLocalAccountState();
  // Clear the natively-cached Google account so the next sign-in shows the
  // account picker again instead of silently reusing the last account.
  try {
    await GoogleSignin.signOut();
  } catch {
    /* not signed in via Google */
  }
  const ended = await endSession(authClient); // must finish before next sign-in, else B links onto A's session
  if (ended !== "not") router.replace("/(auth)/welcome");
  return ended;
}

/** Nobody decided to leave, so what is not saved stays for the same person. */
export async function recoverExpiredSession(authClient: AuthClient) {
  setChangeOwner(null);
  if (await signOutAndReset(authClient) === "not") throw new Error("The phone still holds the expired session.");
}

const LISTED_TITLES = 5;

function unsavedText({ asked, count, titles }: ReturnType<typeof unsavedChanges>) {
  const more = titles.length - LISTED_TITLES;
  const listed = titles.slice(0, LISTED_TITLES).map((title) => `“${title}”`).join(", ");
  const which = listed && `: ${listed}${more > 0 ? ` and ${more} more` : ""}`;
  return `${changeCount(count)} ${count === 1 ? "is" : "are"} not ${asked ? "confirmed" : "saved"} yet${which}.${mayBeSaved(asked, count)}`;
}

let asking = false;

/** Resolves with whether to leave. Unsaved changes end only when the person says so. */
export async function confirmLeaving(title: string, leave: string): Promise<boolean> {
  if (asking) return false;
  asking = true;
  try {
    for (let unsaved = unsavedChanges(); unsaved.count; unsaved = unsavedChanges()) {
      const choice = await new Promise<"leave" | "send" | "stay">((resolve) => chooseOption(title, unsavedText(unsaved), [
        ...(unsaved.sendable ? [{ label: "Send now", onPress: () => resolve("send") }] : []),
        { destructive: true, label: leave, onPress: () => resolve("leave") },
      ], false, () => resolve("stay")));
      if (choice === "stay") return false;
      if (choice === "leave") {
        try {
          endChanges();
        } catch (error) {
          console.error("Unsaved changes could not be discarded:", error);
          showToast({ message: "This phone could not discard the changes, so they are still here. Try again." });
          return false;
        }
        return true;
      }
      showToast({ message: "Sending…" });
      if (!await sendChanges()) return false;
    }
    return true;
  } finally {
    asking = false;
  }
}

/** Sign-out that the person asked for. */
export async function requestSignOut(authClient: AuthClient) {
  if (!await confirmLeaving("Sign out?", "Sign out and discard")) return;
  const ended = await signOutAndReset(authClient);
  if (ended === "here") showToast({ message: "You are signed out on this phone. The server could not be told, so the session there ends later." });
  if (ended === "not") showToast({ message: "This phone could not sign you out. Restart the app and try again." });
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
