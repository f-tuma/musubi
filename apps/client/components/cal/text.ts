import { calendarPhone } from "@musubi/i18n/areas/calendar-phone";
import { useFormat, useText } from "@musubi/i18n/react";
import type { DayNumber } from "@musubi/calendar/view";
import { useMemo } from "react";
import { formatTime } from "@/lib/datetimeFormat";
import { useSettingsStore } from "@/store/useSettingsStore";
import { clockMinutes, dateAt, dayOf } from "./dates";
import type { Drawn, Viewer } from "./viewer";

const MINUTE = 60_000;

/** The sentences the views share. */
export function useCalendarText() {
  const t = useText(calendarPhone);
  const format = useFormat();
  const timeFormat = useSettingsStore((state) => state.timeFormat);
  return useMemo(() => {
    const time = (at: number | Date) => formatTime(new Date(at), timeFormat);
    const day = (number: DayNumber, options: Intl.DateTimeFormatOptions) => format.date(dateAt(number), options);

    /** "1 h 30 min", rounded up, so that a running event never has 0 left. */
    function length(milliseconds: number) {
      const all = Math.ceil(milliseconds / MINUTE), hours = Math.floor(all / 60), minutes = all % 60;
      if (hours === 0) return t("length.minutes", { minutes });
      return minutes === 0 ? t("length.hours", { hours }) : t("length.hoursMinutes", { hours, minutes });
    }

    /** The end of an event, with its day when that is not `from`. */
    function end(at: Date, from: DayNumber) {
      const last = clockMinutes(at) === 0 ? dayOf(at) - 1 : dayOf(at);
      if (last <= from) return time(at);
      return `${day(dayOf(at), { weekday: "short" })} ${time(at)}`;
    }

    /** The line under the name of an event in a day. */
    function detail({ event, block }: Drawn, on: DayNumber, now: number) {
      const until = end(event.end, on);
      if (block?.kind === "event") {
        const state = block.look === "invitation" ? t("state.invitation")
          : block.look === "cancelled" ? t("state.cancelled")
          : block.sign === "attention" ? t("state.attention")
          : block.sign === "waiting" ? t("state.waiting")
          : null;
        if (state) return t("untilPlace", { end: until, place: state });
      }
      if (block?.kind !== "outside-profile" && block?.phase?.is === "running") {
        return t("untilLeft", { end: until, length: length(event.end.getTime() - now) });
      }
      const place = block?.kind === "event" && event.location?.split("\n")[0]?.trim();
      return place ? t("untilPlace", { end: until, place }) : t("until", { end: until });
    }

    /** The name an item goes by. Someone else's time has none. */
    const name = ({ event, block }: Drawn) =>
      block?.kind === "busy" ? t("busy.private") : block?.kind === "outside-profile" ? t("busy.outside") : event.title || t("untitled");

    /** What a screen reader says: name, time, calendars and state. */
    function label(drawn: Drawn, viewer: Viewer, on?: DayNumber) {
      const { block, event, task } = drawn;
      const when = event.isAllDay ? t("allDay") : t("range", { end: end(event.end, on ?? dayOf(event.start)), start: time(event.start) });
      const parts = task ? [t("state.task"), name(drawn)] : [name(drawn), when];
      if (task && !event.isAllDay) parts.push(time(event.start));
      const ids = block?.kind === "event" ? [block.calendarID, ...block.otherIDs] : task ? event.calendars : [];
      parts.push(...ids.flatMap((id) => viewer.sign(id)?.name ?? []));
      if (task?.status === "completed") parts.push(t("state.done"));
      if (block?.kind === "event") {
        if (block.look !== "certain") parts.push(t(`state.${block.look}`));
        if (block.sign) parts.push(t(`state.${block.sign}`));
      }
      if (block?.phase?.is === "running") parts.push(t("state.running"));
      if (block?.phase?.is === "past") parts.push(t("state.past"));
      return parts.join(", ");
    }

    /** Where a held block would land. */
    function moveTime(on: DayNumber, minutes: number, milliseconds: number) {
      const start = dateAt(on, minutes);
      return t("move.when", { day: day(on, { weekday: "short" }), end: time(start.getTime() + milliseconds), start: time(start) });
    }

    return { day, detail, end, label, length, moveTime, name, t, time };
  }, [t, format, timeFormat]);
}

export type CalendarText = ReturnType<typeof useCalendarText>;
