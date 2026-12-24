import { taskHomeCalendarID } from "@musubi/calendar";
import type { Calendar, Task } from "@musubi/types";
import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { useServer } from "@/contexts/ServerContext";
import { useApi } from "@/services/api";
import { taskChanges, updateTask } from "@/services/taskChanges";
import { taskCollectionScope } from "@/services/taskCollection";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useUnsavedTaskStore, type Unsaved } from "@/store/useEventDetailStore";
import { useTasksStore } from "@/store/useTasksStore";
import { TaskEditorModal } from "./TaskEditorModal";

/** The task editor for a refused change, over whichever tab the person is on. */
export function UnsavedTaskEditor() {
  const { apiUrl, authClient } = useServer();
  const scope = taskCollectionScope(apiUrl, authClient.useSession().data?.user.id);
  const { unsaved } = useStore(useUnsavedTaskStore);
  const collection = useStore(useTasksStore);
  const { calendars } = useStore(useCalendarsStore);
  // Renders again when an unconfirmed change is laid over the saved task.
  useStore(taskChanges.store);

  const saved = collection.scope === scope ? collection.tasks.filter(({ id }) => id === unsaved?.op.entity) : [];
  const [task] = taskChanges.apply(saved);
  const calendar = task && calendars.find((one) => one.id === (taskHomeCalendarID(task) ?? task.calendarID));
  const isGone = !!unsaved && !calendar;
  // A task that comes back does not bring its editor back: the person opens it again from the list.
  useEffect(() => {
    if (isGone) useUnsavedTaskStore.getState().close();
  }, [isGone]);
  if (!unsaved || !task || !calendar) return null;
  // What was read under an authorization that ended may not stay on the screen.
  return <Editor key={`${unsaved.op.id}:${task.providerReadRetiredGeneration ?? 0}`} calendar={calendar} scope={scope} task={task} unsaved={unsaved} />;
}

function Editor({ calendar, scope, task, unsaved }: { calendar: Calendar; scope: string | null; task: Task; unsaved: Unsaved }) {
  const api = useApi();
  // The edit is compared with the task that the person has in front of them, not with a newer one.
  const [seen] = useState(task);
  return <TaskEditorModal task={seen} unsaved={unsaved} calendarID={calendar.id} calendars={[calendar]} onClose={useUnsavedTaskStore.getState().close}
    onSave={async (draft) => {
      await updateTask(seen, draft, { api, scope });
      taskChanges.forget(unsaved.op);
    }} />;
}
