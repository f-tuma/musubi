import { Feather } from "@expo/vector-icons";
import { isCalendarTask } from "@musubi/calendar";
import type { Event, Task } from "@musubi/types";
import { useStore } from "zustand";
import { colors } from "@/constants/theme";
import { eventChanges } from "@/services/eventChanges";
import { taskChanges } from "@/services/taskChanges";

type Shown = Event | Task;

/** What the changes call the item: an occurrence stands for its series, a deadline for its task. */
export function changedId(item: Shown) {
  // A task can have a start too.
  if (!("calendars" in item)) return item.id;
  if (isCalendarTask(item)) return item.calendarTask.id;
  const occurrence = `_${item.start.getTime()}`;
  return item.id.endsWith(occurrence) ? item.id.slice(0, -occurrence.length) : item.id;
}

/** Tells which items have a change that is only on this phone so far. */
export function useWaits(): (item: Shown) => boolean {
  // As text, so that only a different set renders again.
  const events = useStore(eventChanges.store, ({ state }) => eventChanges.waiting(state).join());
  const tasks = useStore(taskChanges.store, ({ state }) => taskChanges.waiting(state).join());
  const waiting = new Set(`${events},${tasks}`.split(","));
  return (item) => waiting.has(changedId(item));
}

/** For the name of a row that carries the mark. */
export const waitingLabel = (waits: boolean) => (waits ? ", waiting for the server" : "");

/** Stands before the title, where a title that is cut off does not hide it. */
export function WaitingMark({ color, item, size = 13 }: { color?: string; item: Shown; size?: number }) {
  const waits = useWaits();
  return waits(item) ? <><Feather accessibilityLabel="Waiting for the server" color={color ?? colors.textSecondary} name="upload-cloud" size={size} />{" "}</> : null;
}
