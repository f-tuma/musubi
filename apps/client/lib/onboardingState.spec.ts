import { beforeEach, expect, it } from "vitest";
import { ONBOARDING_ROUTES, getOnboardingRoute, resetOnboardingRoute, setOnboardingRoute } from "./onboardingState";

beforeEach(() => resetOnboardingRoute());

it("lists the steps in the order the user walks them", () => {
  expect(ONBOARDING_ROUTES).toEqual(["/onboarding", "/onboarding/calendar", "/onboarding/sync", "/onboarding/share"]);
});

it("starts at the first step", () => {
  expect(getOnboardingRoute()).toBe("/onboarding");
});

it("resumes at the last step reached", () => {
  for (const route of ONBOARDING_ROUTES) {
    setOnboardingRoute(route);
    expect(getOnboardingRoute()).toBe(route);
  }
});

it("refuses a pathname that is not an onboarding step", () => {
  setOnboardingRoute("/onboarding/sync");
  for (const pathname of ["/debug", "/onboarding/", "/onboarding/sync?x=1", "/onboarding/unknown", ""]) {
    setOnboardingRoute(pathname);
    expect(getOnboardingRoute()).toBe("/onboarding/sync");
  }
});

it("returns to the first step after a reset", () => {
  setOnboardingRoute("/onboarding/share");
  resetOnboardingRoute();
  expect(getOnboardingRoute()).toBe("/onboarding");
});
