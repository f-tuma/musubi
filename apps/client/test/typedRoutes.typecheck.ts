import type { Href } from "expo-router";

// Compiled by `tsc`, never run. Proves the typecheck knows the app's routes:
// without the generated `.expo/types/router.d.ts` every string is a valid
// `Href`, the error expected below does not happen, and the typecheck fails.
// `pnpm --filter @musubi/client typecheck` generates the types first.

// @ts-expect-error a route that does not exist must not compile
export const unknownRoute: Href = "/no-such-route";

export const knownRoute: Href = "/onboarding/calendar";
