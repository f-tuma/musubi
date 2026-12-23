/** The onboarding steps, in the order the user walks them. */
export const ONBOARDING_ROUTES = [
  "/onboarding",
  "/onboarding/calendar",
  "/onboarding/sync",
  "/onboarding/share",
] as const;

export type OnboardingRoute = (typeof ONBOARDING_ROUTES)[number];

// Where in onboarding the user last was. Module-level on purpose: it survives
// the deep-link re-navigation after an OAuth connect (which used to reset the
// flow to step 1), and resets naturally with a full app restart.
let lastRoute: OnboardingRoute = "/onboarding";

function isOnboardingRoute(pathname: string): pathname is OnboardingRoute {
  return (ONBOARDING_ROUTES as readonly string[]).includes(pathname);
}

// Records the current step. The pathname is the app's current route, which is
// another screen's while an onboarding step stays mounted under it, so
// anything that is not a step is refused and the last step is kept.
export function setOnboardingRoute(pathname: string) {
  if (isOnboardingRoute(pathname)) lastRoute = pathname;
}

export function getOnboardingRoute(): OnboardingRoute {
  return lastRoute;
}

// Sign-out / account switch happens within the same process, so `lastRoute`
// would otherwise carry the previous user's mid-flow step into a fresh
// onboarding (landing on step 3 with no back stack). Reset it to the start.
export function resetOnboardingRoute() {
  lastRoute = "/onboarding";
}
