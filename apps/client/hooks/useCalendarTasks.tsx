import { calendarTasks, isCalendarTask, taskCapabilities, taskDisplayCalendar } from "@musubi/calendar";
import type { Event } from "@musubi/types";
import { useCallback, useMemo, useState } from "react";
import { useFocusEffect } from "expo-router";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { changeTask, type QuickTaskChange } from "@/services/taskChanges";
import { showUnlisted } from "@/lib/changeErrors";
import { acceptTaskMutation } from "@/services/taskCollection";
import { useTaskCollection } from "@/hooks/useTaskCollection";
import { TaskDetailModal } from "@/components/tasks/TaskDetailModal";
import { showToast } from "@/components/ui/Toast";
import { userFacingError } from "@/lib/network";

export function useCalendarTasks() {
  const { tasks, scope, apiRef, refresh } = useTaskCollection();
  const calendars = useCalendarsStore(s => s.calendars);
  const [selected, select] = useState<{ scope: string | null; id: string }>();
  useFocusEffect(useCallback(() => {
    void refresh().catch(error => showToast({ message: userFacingError(error, "Could not load calendar tasks.") }));
  }, [refresh]));
  const detail = selected?.scope === scope ? tasks.find(task => task.id === selected?.id) : undefined;
  const calendar = detail ? taskDisplayCalendar(detail, calendars) : undefined;
  const editable = !!detail && taskCapabilities(detail, calendars).edit;
  function change(change: QuickTaskChange) {
    if (!detail || !editable) return;
    void changeTask(detail, change, { api: apiRef.current, scope }).catch(showUnlisted("Could not update task."));
  }
  /** Ticks a task off, or on again, right in the calendar. */
  const check = useCallback((event: Event) => {
    const task = isCalendarTask(event) ? tasks.find(({ id }) => id === event.calendarTask.id) : undefined;
    if (!task || !taskCapabilities(task, calendars).edit) return;
    void changeTask(task, { status: task.status === "completed" ? "needs-action" : "completed" }, { api: apiRef.current, scope }).catch(showUnlisted("Could not update task."));
  }, [apiRef, calendars, scope, tasks]);
  const openRelated = (id: string) => select({ scope, id });
  return {
    items: useMemo(() => calendarTasks(tasks, calendars), [tasks, calendars]),
    check,
    refresh,
    open: useCallback((event: Event) => {
      if (!isCalendarTask(event)) return false;
      select({ scope, id: event.calendarTask.id });
      return true;
    }, [scope]),
    detail: detail ? <TaskDetailModal key={scope + detail.id} task={detail} relatedTask={tasks.find(item => item.id === detail.relatedTo)} onOpenRelated={openRelated} calendar={calendar} calendars={calendars}
      editable={editable} scope={scope} onSaved={saved => {
        if (acceptTaskMutation(scope, detail.id, saved) && !saved) select(undefined);
      }} onClose={() => select(undefined)}
      onStatus={status => change({ status })} onPriority={priority => change({ priority })} /> : null,
  };
}
