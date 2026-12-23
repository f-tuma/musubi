import { taskCanEdit, taskCapabilities } from "@musubi/calendar";
import type { Calendar, Task } from "@musubi/types";

/** Only this browser has it so far; the server counts revisions from one. */
function isNewTask(task: Task) {
  return task.revision === 0 && task.capabilities !== undefined;
}

/** A task that is still being created may already be changed. */
export function canEditTask(task: Task, editableCalendarIds: ReadonlySet<string>) {
  return isNewTask(task) ? task.capabilities!.edit : taskCanEdit(task, editableCalendarIds);
}

export function capabilitiesOf(task: Task, calendars: readonly Calendar[]) {
  return isNewTask(task) ? task.capabilities! : taskCapabilities(task, calendars);
}
