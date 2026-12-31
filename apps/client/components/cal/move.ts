import type { Event, EventWriteRequest } from "@musubi/types";
import { chooseOption } from "@/lib/confirm";
import { showUnlisted } from "@/lib/changeErrors";
import { warn } from "@/lib/haptics";
import { applySeriesEdit } from "@/lib/seriesEdit";
import { withOccurrenceTime } from "@/lib/liveEvent";
import type { useApi } from "@/services/api";
import { addEvent, applyEventScope, draggedEvent, moveEvent, undoMove, updateEvent } from "@/services/eventChanges";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { showToast } from "@/components/ui/Toast";
import { dateAt, dayOf } from "./dates";
import type { DropTarget } from "./drag";
import { daysOf } from "./items";
import type { CalendarText } from "./text";

const DAY = 86_400_000, HOUR = 3_600_000, UNDO_MS = 9000;

type Context = { api: ReturnType<typeof useApi>; events: readonly Event[]; text: CalendarText; timeZone: string };

/** The time an event has where it was dropped. */
export function droppedAt(event: Event, { day, minutes }: NonNullable<DropTarget>, timeZone: string): Pick<Event, "start" | "end" | "isAllDay"> {
  if (minutes === null) {
    const { endDay, startDay } = daysOf(event, timeZone);
    return { end: new Date((day + endDay - startDay - 1) * DAY), isAllDay: true, start: new Date(day * DAY) };
  }
  const start = dateAt(day, minutes);
  return { end: new Date(start.getTime() + (event.isAllDay ? HOUR : event.end.getTime() - event.start.getTime())), isAllDay: false, start };
}

/** The stored row an occurrence comes from. */
const masterOf = (events: readonly Event[], event: Event) =>
  events.find(({ id }) => id === event.id) ?? events.find(({ id }) => id === event.id.replace(/_\d+$/, ""));

/** Moves a dropped event, after the questions that only a person can answer. */
export async function dropEvent(event: Event, target: NonNullable<DropTarget>, { api, events, text, timeZone }: Context): Promise<void> {
  const { t } = text, name = event.title || t("untitled");
  const to = droppedAt(event, target, timeZone);
  if (to.isAllDay === event.isAllDay && to.start.getTime() === event.start.getTime()) return;
  // Nothing goes to guests because a finger slipped.
  if (event.hasAttendees && !(await agrees(t("move.guestsTitle", { name }), t("move.guestsHint"), t("move.guestsSend")))) return;
  try {
    const master = masterOf(events, event);
    const done = to.isAllDay ? t("move.doneAllDay", { day: text.day(target.day, { day: "numeric", month: "long", weekday: "long" }), name })
      : t("move.done", { name, start: `${dayOf(to.start) === dayOf(event.start) ? "" : `${text.day(target.day, { weekday: "long" })} `}${text.time(to.start)}` });
    if (master?.recurrence) {
      const occurrence = withOccurrenceTime(master, event);
      const saved = await applySeriesEdit({
        addEvent: (created: Event, options) => addEvent(created, api, options),
        applyEventScope: (scoped, request) => applyEventScope(scoped, request, api),
        edited: draggedEvent(occurrence, to.start, to.end, to.isAllDay),
        master, occurrence,
        provider: useCalendarsStore.getState().calendars.find(({ id }) => id === master.originCalendarID)?.provider,
        updateEvent: (changed: EventWriteRequest) => updateEvent(changed, api),
      });
      if (saved !== false) showToast({ message: done });
      return;
    }
    const saved = await moveEvent(event, to.start, to.end, api, to.isAllDay);
    showToast({
      actionLabel: t("move.undo"), message: done, visibleMs: UNDO_MS,
      onAction: () => { void undoMove(saved, event, api).catch(showUnlisted(t("move.undoFailed"))); },
    });
  } catch (error) {
    warn();
    showUnlisted(t("move.failed"))(error);
  }
}

const agrees = (title: string, message: string, label: string) =>
  new Promise<boolean>((resolve) => chooseOption(title, message, [{ label, onPress: () => resolve(true) }], true, () => resolve(false)));
