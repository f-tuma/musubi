import { calendar as texts } from "@musubi/i18n/areas/calendar";
import { formatFor, textFor } from "@musubi/i18n";
import { useLanguage } from "@musubi/i18n/react";
import type { TaskCircle } from "@musubi/calendar/tasks";
import type { EventBlock } from "@musubi/calendar/view";
import type { Settings } from "@musubi/types";
import { useMemo } from "react";
import type { CalendarLooks } from "./calendar-looks";

const MINUTE = 60_000;

export type BlockWhen = { start: Date; end: Date; isAllDay?: boolean };

/** Times and the spoken sentence of a block, the same in every view. */
export function useBlockText(timeFormat: Settings["timeFormat"]) {
  const language = useLanguage();

  return useMemo(() => {
    const t = textFor(language, texts);
    const format = formatFor(language);
    const clock = (value: Date) =>
      format.date(value, { hour: timeFormat === "12h" ? "numeric" : "2-digit", hourCycle: timeFormat === "12h" ? "h12" : "h23", minute: "2-digit" });
    const range = ({ start, end }: BlockWhen) => t("time.range", { start: clock(start), end: clock(end) });
    /** "36 min", "2 h", "1 h 6 min": whole minutes, a started one counts. */
    const length = (milliseconds: number) => {
      const total = Math.max(1, Math.ceil(milliseconds / MINUTE));
      const hours = Math.floor(total / 60), minutes = total % 60;
      return hours === 0 ? t("time.minutes", { count: minutes })
        : minutes === 0 ? t("time.hours", { count: hours })
        : t("time.hoursMinutes", { hours, minutes });
    };
    const remaining = (end: Date, now: number) => t("block.remaining", { time: length(end.getTime() - now) });

    /** Title, time, calendar and state: everything the pixels say. */
    const label = (
      block: EventBlock,
      { title, when, looks, task }: { title: string; when: string; looks: CalendarLooks; task?: TaskCircle },
    ) => {
      if (block.kind === "busy") return t("label.busy", { when });
      if (block.kind === "outside-profile") return t("label.busyOutside", { when });
      const states = [
        block.look === "invitation" ? t("state.invitation")
          : block.look === "maybe" ? t("state.maybe")
          : block.look === "cancelled" ? t("state.cancelled")
          : null,
        block.sign === "attention" ? t("state.attention") : block.sign === "waiting" ? t("state.waiting") : null,
        task === "done" ? t("state.done")
          : task === "started" ? t("state.started")
          : task ? null
          : block.phase?.is === "running" ? t("state.running")
          : block.phase?.is === "past" ? t("state.past")
          : null,
      ].filter(state => state !== null);
      const calendar = format.list(
        [block.calendarID, ...block.otherIDs].flatMap(id => looks.get(id)?.name ?? []),
      );
      const values = { title, when, calendar };
      if (states.length === 0) return t(task ? "label.task" : "label.event", values);
      return t(task ? "label.taskWithState" : "label.eventWithState", { ...values, state: format.list(states) });
    };

    return { t, format, clock, range, length, remaining, label };
  }, [language, timeFormat]);
}

export type BlockText = ReturnType<typeof useBlockText>;
