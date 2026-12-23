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
import { confirm } from "@/lib/confirm";
import { changeCount, endChanges, unsavedCount } from "@/services/changes";
import { resetFederatedAccounts } from "@/services/federation";

// THE sign-out sequence — Settings (user action), account delete and session
// expiry recovery all route through here so no path forgets a cleanup step:
// stores → launcher widget → SQLite mirror → scheduled notifications → native
// Google session → Better Auth session → welcome screen.
export async function resetLocalAccountState(options: { requireNotificationCancellation?: boolean } = {}) {
  const unsaved = endChanges();
  if (unsaved) showToast({ message: `${changeCount(unsaved)} may not have been saved.` });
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

export async function signOutAndReset(authClient: {
  signOut: () => Promise<unknown>;
}) {
  await resetLocalAccountState();
  // Clear the natively-cached Google account so the next sign-in shows the
  // account picker again instead of silently reusing the last account.
  try {
    await GoogleSignin.signOut();
  } catch {
    /* not signed in via Google */
  }
  await authClient.signOut(); // must finish before next sign-in, else B links onto A's session
  router.replace("/(auth)/welcome");
}

/** Sign-out that the person asked for: unsaved changes end only when they agree. */
export function requestSignOut(authClient: Parameters<typeof signOutAndReset>[0]) {
  const unsaved = unsavedCount();
  if (!unsaved) return signOutAndReset(authClient);
  const [are, them] = unsaved === 1 ? ["is", "it"] : ["are", "them"];
  confirm({
    title: "Sign out?",
    message: `${changeCount(unsaved)} ${are} not saved yet. Signing out discards ${them}.`,
    confirmLabel: "Sign out",
  }, () => {
    endChanges(); // Agreed to, so it is not told again.
    void signOutAndReset(authClient);
  });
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
