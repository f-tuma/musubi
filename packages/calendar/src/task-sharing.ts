import { can, calendarSupportsTaskLinks, type Calendar, type Task } from "@musubi/types";

/**
 * Whether the person's own server keeps tasks for this calendar. Every task goes
 * there, and it refuses a calendar that lives on another Musubi server.
 */
export function calendarTakesTasks(calendar: Calendar): boolean {
  if (calendar.provider === "musubi") return false;
  return calendar.provider ? calendar.supportsTasks === true : calendar.supportsTasks !== false;
}

/** Where the person may create and change tasks. */
export function taskCalendarEditable(calendar: Calendar): boolean {
  return calendarTakesTasks(calendar) && can(calendar.role, "editTasks");
}

/** Membership is distinct from ownership. A readable mirror never becomes home. */
export function taskCalendarIDs(task: Task): string[] {
  return [...new Set(task.calendarIDs ?? [task.calendarID])];
}

export function taskHomeCalendarID(task: Task): string | undefined {
  return task.calendarIDs ? task.originCalendarID ?? undefined : task.calendarID;
}

export function taskHasRevision(task: Task): boolean {
  const revision = task.revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0;
}

export function taskCanEdit(task: Task, editableCalendarIDs: ReadonlySet<string>): boolean {
  if (!taskHasRevision(task)) return false;
  if (task.capabilities) return task.capabilities.edit;
  const home = taskHomeCalendarID(task);
  return !!home && editableCalendarIDs.has(home);
}

export function taskCapabilities(task: Task, calendars: readonly Calendar[]) {
  if (!taskHasRevision(task)) return { edit: false, delete: false, link: false, fork: false, unlinkCalendarIDs: [] as string[] };
  if (task.capabilities) return task.capabilities;
  const editable = new Set(calendars.filter(taskCalendarEditable).map(calendar => calendar.id));
  const home = taskHomeCalendarID(task);
  const edit = !!home && editable.has(home);
  return { edit, delete: edit, link: false, fork: false, unlinkCalendarIDs: [] as string[] };
}

/** Use home pigment when readable, otherwise a readable membership's pigment. */
export function taskDisplayCalendar(task: Task, calendars: readonly Calendar[]): Calendar | undefined {
  const home = taskHomeCalendarID(task);
  return calendars.find(calendar => calendar.id === home) ?? calendars.find(calendar => taskCalendarIDs(task).includes(calendar.id));
}

export function uniqueTasks(tasks: readonly Task[]): Task[] {
  const byId = new Map<string, Task>();
  for (const task of tasks) {
    const previous = byId.get(task.id);
    if (previous && ((previous.revision ?? 0) > (task.revision ?? 0) || (previous.revision === task.revision && (previous.providerReadRetiredGeneration ?? 0) > (task.providerReadRetiredGeneration ?? 0)))) continue;
    byId.set(task.id, task);
  }
  return [...byId.values()];
}

/** A copy has its own home; a live link must be maintainable for its lifetime. */
export function taskSharingTargets(task: Task, calendars: readonly Calendar[], action: "link" | "fork"): Calendar[] {
  const memberships = new Set(taskCalendarIDs(task));
  return calendars.filter(calendar => taskCalendarEditable(calendar)
    && (!task.recurrence || !calendar.provider)
    && (action === "fork" || calendarSupportsTaskLinks(calendar) && !memberships.has(calendar.id)));
}
