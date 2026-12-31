import { useCalendarsStore } from "@/store/useCalendarsStore";

/** Whether an account waits for the person to sign in to it again. One that only
 * does not answer is read again by itself and asks for nothing. */
export function useAccountAttention(): boolean {
  return useCalendarsStore((state) => state.calendars.some((calendar) => calendar.syncStatus === "reconnect_required"));
}
