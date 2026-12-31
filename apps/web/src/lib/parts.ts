import { partsOf, type Part } from "@musubi/types";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { getServerCapabilities, getSettings } from "~/api/resources";

/** The parts this app has a space for, in the order of the rail. */
const BUILT: readonly Part[] = ["calendar", "tasks"];

/** What this server offered last, for a start without a connection. */
const SERVICES_KEY = "musubi:services";

function rememberedServices(): string[] | undefined {
  try {
    const known: unknown = JSON.parse(window.localStorage.getItem(SERVICES_KEY) ?? "null");
    return Array.isArray(known) ? known.filter((name) => typeof name === "string") : undefined;
  } catch {
    // Private mode, or no window yet: every part shows until the server answers.
    return undefined;
  }
}

/**
 * The parts of Musubi in the browser: `offered` by the server, and `shown` once
 * the ones this person turned off are gone. Neither is ever empty.
 */
export function useParts(userId: string): { offered: Part[]; shown: Part[] } {
  const origin = getServerOrigin();
  const { data: capabilities } = useQuery({
    queryFn: ({ signal }) => getServerCapabilities(signal),
    queryKey: ["server-capabilities", origin],
    staleTime: 5 * 60_000,
  });
  const { data: settings } = useQuery({
    queryFn: ({ signal }) => getSettings(signal),
    queryKey: queryKeys.settings(origin, userId),
  });

  useEffect(() => {
    if (!capabilities) return;
    try {
      if (capabilities.services) window.localStorage.setItem(SERVICES_KEY, JSON.stringify(capabilities.services));
      else window.localStorage.removeItem(SERVICES_KEY);
    } catch {
      // Private mode, as above.
    }
  }, [capabilities]);

  const hidden = settings?.hiddenPartsWeb;
  return useMemo(
    () => partsOf(BUILT, capabilities ? capabilities.services : rememberedServices(), hidden),
    [capabilities, hidden],
  );
}
