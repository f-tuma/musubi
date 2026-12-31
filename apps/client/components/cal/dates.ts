import type { DayNumber } from "@musubi/calendar/view";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

const DAY = 86_400_000;
const MINUTE = 60_000;

/** The day a local date shows, as the calendar rules count days. */
export const dayOf = (date: Date): DayNumber => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;

/** A clock time on a day, in the time zone of the phone. */
export function dateAt(day: DayNumber, minutes = 0): Date {
  const utc = new Date(day * DAY);
  return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate(), 0, minutes);
}

/** The first day of the week that `day` is in. 1970-01-01 was a Thursday. */
export const weekOf = (day: DayNumber, weekStartsOn: 0 | 1): DayNumber => day - (((day + 4 - weekStartsOn) % 7) + 7) % 7;

/** What the clock shows, in minutes after midnight. */
export const clockMinutes = (date: Date) => date.getHours() * 60 + date.getMinutes();

/** The time, new at every full minute and when the app comes back. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      setNow(Date.now());
      clearTimeout(timer);
      timer = setTimeout(tick, MINUTE - (Date.now() % MINUTE) + 20);
    };
    timer = setTimeout(tick, MINUTE - (Date.now() % MINUTE) + 20);
    const state = AppState.addEventListener("change", (next) => { if (next === "active") tick(); });
    return () => { clearTimeout(timer); state.remove(); };
  }, []);
  return now;
}
