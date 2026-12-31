import { partsOf, type Part } from "@musubi/types";
import { useMemo } from "react";
import { useServer } from "@/contexts/ServerContext";
import { useServicesStore } from "@/store/useServicesStore";
import { useSettingsStore } from "@/store/useSettingsStore";

/** The parts this app has a tab for, in the order of the tabs. */
const BUILT: readonly Part[] = ["calendar", "tasks"];

/**
 * The parts of Musubi in the phone: `offered` by the server, and `shown` once
 * the ones this person turned off here are gone. Neither is ever empty. Both
 * come from the device first, so a start without a connection shows the same.
 */
export function useParts(): { offered: Part[]; shown: Part[] } {
  const { apiUrl } = useServer();
  const known = useServicesStore((state) => state.known);
  const hidden = useSettingsStore((state) => state.hiddenPartsPhone);
  return useMemo(
    () => partsOf(BUILT, known?.apiUrl === apiUrl ? known.services : undefined, hidden),
    [apiUrl, hidden, known],
  );
}
