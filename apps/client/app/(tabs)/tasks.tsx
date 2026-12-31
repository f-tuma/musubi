import { counted } from "@musubi/calendar/text";
import { useServer } from "@/contexts/ServerContext";
import { calendarTakesTasks, taskCalendarEditable, taskCapabilities, taskCalendarIDs, taskDisplayCalendar, uniqueTasks } from "@musubi/calendar";
import { showUnlisted } from "@/lib/changeErrors";
import { addTask, changeTask, type QuickTaskChange } from "@/services/taskChanges";
import { acceptTaskMutation } from "@/services/taskCollection";
import { useTasksStore } from "@/store/useTasksStore";
import { completeWidgetTask } from "@/services/widgetTaskActions";
import { getEventLifecycle } from "@/store/useEventsStore";
import { useTaskCollection } from "@/hooks/useTaskCollection";
import CalendarWidgetSettingsModal from "@/components/calendar/CalendarWidgetSettingsModal";
import { useWaits, waitingLabel, WaitingMark } from "@/components/WaitingMark";
import { TaskEditorModal } from "@/components/tasks/TaskEditorModal";
import { spacing, typeSizes, calendarPigment } from "@musubi/design-system";
import { uuidv7 } from "uuidv7";
import { TaskDetailModal } from "@/components/tasks/TaskDetailModal";
import { taskPriorityLabel, formatTaskDate } from "@/lib/taskPresentation";
import { useSettingsStore } from "@/store/useSettingsStore";
import { ProviderIcon } from "@/components/calendar/ProviderIcon";
import { CalendarFilterBar } from "@/components/calendar/CalendarFilterBar";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, Text, View } from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { Feather } from "@expo/vector-icons";
import { providerFlavor, type Task, type TaskStatus } from "@musubi/types";
import { colors, fonts, styles } from "@/constants/theme";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { Tap } from "@/components/ui/Tap";
import { OptionPicker } from "@/components/ui/OptionPicker";
import { Empty } from "@/components/ui/Empty";
import { showToast } from "@/components/ui/Toast";
import { userFacingError } from "@/lib/network";

const phases: { value: TaskStatus; label: string; icon: "circle" | "clock" | "check-circle" | "x-circle" }[] = [
  { value: "needs-action", label: "Needs action", icon: "circle" },
  { value: "in-process", label: "In progress", icon: "clock" },
  { value: "completed", label: "Completed", icon: "check-circle" },
  { value: "cancelled", label: "Cancelled", icon: "x-circle" },
];

export default function TasksTab() {
  const { apiUrl, authClient } = useServer();
  const userId = authClient.useSession().data?.user.id;
  const scope = JSON.stringify([apiUrl, userId]);
  return <TasksTabScreen key={scope} userId={userId ?? ""} />;
}

function TasksTabScreen({ userId }: { userId: string }) {
  const { tasks, ready, status, refreshing, error, scope, apiRef, refresh } = useTaskCollection();
  const params = useLocalSearchParams<{ taskId?: string | string[]; widgetRefresh?: string | string[]; tasksWidgetId?: string | string[]; widgetComplete?: string | string[]; widgetAdd?: string | string[] }>();
  const taskId = Array.isArray(params.taskId) ? params.taskId[0] : params.taskId;
  const widgetRefresh = Array.isArray(params.widgetRefresh) ? params.widgetRefresh[0] : params.widgetRefresh;
  const tasksWidgetId = Array.isArray(params.tasksWidgetId) ? params.tasksWidgetId[0] : params.tasksWidgetId;
  const widgetComplete = Array.isArray(params.widgetComplete) ? params.widgetComplete[0] : params.widgetComplete;
  const widgetAdd = Array.isArray(params.widgetAdd) ? params.widgetAdd[0] : params.widgetAdd;
  const widgetSettingsNumber = tasksWidgetId && /^\d+$/.test(tasksWidgetId) ? Number(tasksWidgetId) : NaN;
  const widgetSettingsId = Number.isSafeInteger(widgetSettingsNumber) ? widgetSettingsNumber : null;
  const dateFormat = useSettingsStore(s => s.dateFormat);
  const timeFormat = useSettingsStore(s => s.timeFormat);
  const { calendars, activeCals, soloCalId, toggleCal, soloCalendar } = useCalendarsStore();
  const waits = useWaits();
  const [phaseFilter, setPhaseFilter] = useState<TaskStatus>("needs-action");
  const [creating, setCreating] = useState<string>();
  const newId = useRef(uuidv7());
  const [detailId, setDetailId] = useState<string>();
  const [selected, setSelected] = useState<Task>();
  const [saving, setSaving] = useState<string>();
  const editableCalendars = calendars.filter(taskCalendarEditable);
  const widgetCreationTarget = widgetAdd === "1" ? editableCalendars.find(calendar => activeCals.has(calendar.id)) ?? editableCalendars[0] : undefined;
  const creationCalendar = creating ?? widgetCreationTarget?.id;
  const claimedWidgetAction = useRef<string | undefined>(undefined);
  const screenActive = useRef(true);
  const latestLinkedTask = useRef(taskId);
  useEffect(() => { screenActive.current = true; return () => { screenActive.current = false; }; }, []);
  useEffect(() => { latestLinkedTask.current = taskId; }, [taskId]);
  useEffect(() => {
    if (!scope || !taskId || !widgetComplete || claimedWidgetAction.current === widgetComplete || saving || status === "not-loaded" || status === "cached") return;
    claimedWidgetAction.current = widgetComplete;
    router.setParams({ widgetComplete: "" });
    const lifecycle = getEventLifecycle();
    setSaving(taskId);
    void completeWidgetTask(scope, taskId, widgetComplete, apiRef.current).then(completed => {
      if (completed && screenActive.current && latestLinkedTask.current === taskId) router.setParams({ taskId: "" });
    }).catch(error => {
      if (screenActive.current && lifecycle === getEventLifecycle()) showToast({ message: userFacingError(error, "Could not complete task.") });
    }).finally(() => { if (screenActive.current && lifecycle === getEventLifecycle()) setSaving(undefined); });
  }, [scope, taskId, widgetComplete, saving, status, apiRef]);
  useEffect(() => { if (widgetAdd === "1") newId.current = uuidv7(); }, [widgetAdd]);
  useEffect(() => {
    if (widgetAdd !== "1" || !scope || !calendars.length) return;
    if (!widgetCreationTarget) {
      router.setParams({ widgetAdd: "" });
      showToast({ message: "No editable task calendar is available." });
    }
  }, [widgetAdd, scope, calendars.length, widgetCreationTarget]);
  useFocusEffect(useCallback(() => { void refresh().catch(() => {}); }, [refresh]));
  useEffect(() => {
    if (widgetRefresh !== "1" || !scope) return;
    void refresh(true).catch(() => {});
    router.setParams({ widgetRefresh: "" });
  }, [widgetRefresh, scope, refresh]);
  useEffect(() => {
    if (!taskId || !scope) return;
    // One that is being deleted here is closed by whoever deletes it.
    const task = tasks.find(item => item.id === taskId) ?? useTasksStore.getState().tasks.find(item => item.id === taskId);
    if (!task && (status === "ready" || status === "unauthorized")) {
      router.setParams({ taskId: "" });
      if (status === "ready") showToast({ message: "This task is no longer available." });
    }
  }, [taskId, scope, tasks, status]);
  // A widget link remains the source of the open detail until it is dismissed.
  // Deriving it avoids copying asynchronous hydration into component state and
  // also lets a repeated link replace whichever task is already open.
  const closeDetail = () => {
    setDetailId(undefined);
    if (taskId) router.setParams({ taskId: "" });
  };
  const openDetail = (id: string) => {
    setDetailId(id);
    if (taskId) router.setParams({ taskId: "" });
  };

  const change = (task: Task | undefined, wanted: QuickTaskChange) => {
    if (!task || !taskCapabilities(task, calendars).edit) return;
    void changeTask(task, wanted, { api: apiRef.current, scope }).catch(showUnlisted("Could not update task."));
  };

  const detail = tasks.find(task => task.id === (taskId && ready ? taskId : detailId));
  const detailCalendar = detail ? taskDisplayCalendar(detail, calendars) : undefined;
  const detailEditable = !!detail && taskCapabilities(detail, calendars).edit;

  const filtered = uniqueTasks(tasks).filter(task => taskCalendarIDs(task).some(id => activeCals.has(id)));
  const taskCalendars = calendars.filter(calendar => calendarTakesTasks(calendar) || tasks.some(task => taskCalendarIDs(task).includes(calendar.id)));

  return <View style={styles.screen}>
    <View style={[styles.header, { flexDirection: "row", alignItems: "center", justifyContent: "space-between" }]}>
      <Text style={styles.screenTitle}>Tasks</Text>
      <Tap accessibilityLabel="Refresh tasks" onPress={() => { void refresh(true).catch(() => {}); }} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
        {refreshing ? <ActivityIndicator color={colors.textSecondary} /> : <Feather name="refresh-cw" size={18} color={colors.textSecondary} />}
      </Tap>
    </View>
    <CalendarFilterBar calendars={taskCalendars} activeCals={activeCals} soloCalId={soloCalId} onToggle={toggleCal} onSolo={soloCalendar} />
    <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", paddingHorizontal: spacing[2], backgroundColor: colors.surfacePanel, borderBottomWidth: 1, borderBottomColor: colors.borderSubtle }}>
      {phases.map(phase => <Tap key={phase.value} accessibilityRole="tab" accessibilityLabel={`${phase.label}, ${counted(filtered.filter(task => task.status === phase.value).length, "task")}`} accessibilityState={{ selected: phaseFilter === phase.value }}
        onPress={() => setPhaseFilter(phase.value)} scaleTo={1} style={{ flexGrow: 1, minWidth: "22%", minHeight: 52, padding: spacing[2], alignItems: "center", justifyContent: "center", gap: spacing[1], borderBottomWidth: 2, borderBottomColor: phaseFilter === phase.value ? colors.controlFill : "transparent" }}>
        <Feather name={phase.icon} size={16} color={phaseFilter === phase.value ? colors.textPrimary : colors.textSecondary} />
        <Text style={{ fontFamily: fonts.sans, fontSize: typeSizes[11], color: phaseFilter === phase.value ? colors.textPrimary : colors.textSecondary }}>{phase.label}</Text>
      </Tap>)}
    </View>
    <ScrollView key={phaseFilter} contentContainerStyle={{ paddingHorizontal: spacing[4], paddingTop: spacing[1], paddingBottom: 96, gap: spacing[4] }} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { void refresh(true).catch(() => {}); }} />}>
      {error ? <Text accessibilityRole="alert" style={{ color: colors.textSecondary }}>{error}</Text> : null}
      {ready && !filtered.some(task => task.status === phaseFilter) && !refreshing && !error ? <Empty text="No tasks in this view" /> : null}
      {phases.filter(phase => phase.value === phaseFilter).map(phase => {
        const items = filtered.filter(task => task.status === phase.value);
        if (!items.length) return null;
        return <View key={phase.value}>
          {items.map((task, index) => {
            const calendar = taskDisplayCalendar(task, calendars);
            const editable = taskCapabilities(task, calendars).edit;
            return <View key={task.id} style={{ flexDirection: "row", alignItems: "center", gap: spacing[2], paddingVertical: spacing[3], borderBottomWidth: index < items.length - 1 ? 1 : 0, borderBottomColor: colors.borderSubtle }}>
              <Tap disabled={!editable || !!saving} accessibilityLabel={`Change status of ${task.title}, ${phase.label}`} onPress={() => setSelected(task)} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
                {saving === task.id ? <ActivityIndicator color={colors.textSecondary} /> : <Feather name={phase.icon} size={21} color={colors.textSecondary} />}
              </Tap>
              <Tap onPress={() => openDetail(task.id)} accessibilityLabel={`Open task: ${task.title}${waitingLabel(waits(task))}`} scaleTo={1} style={{ flex: 1, gap: spacing[1], minHeight: 44, justifyContent: "center" }}>
                <Text style={{ fontFamily: fonts.sans, fontSize: typeSizes[15], color: task.status === "completed" || task.status === "cancelled" ? colors.textSecondary : colors.textPrimary, textDecorationLine: task.status === "completed" ? "line-through" : "none" }}><WaitingMark item={task} />{task.title}</Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <ProviderIcon provider={calendar ? providerFlavor(calendar) : undefined} color={calendar ? calendarPigment(calendar.color).color : colors.textSecondary} />
                  <Text style={{ flexShrink: 1, fontFamily: fonts.sans, fontSize: 12, color: colors.textSecondary }}>{calendar?.name ?? "Calendar"}{task.due ? ` · ${formatTaskDate(task.due, task.isAllDay, dateFormat, timeFormat)}` : ""}</Text>
                  {task.priority > 0 && task.priority <= 5 ? <>
                  <Text style={{ fontFamily: fonts.sans, fontSize: 12, color: colors.textSecondary }}>·</Text>
                  <Feather name="flag" size={13} color={task.priority > 0 && task.priority <= 4 ? colors.accentPrimary : colors.textSecondary} />
                  <Text style={{ fontFamily: fonts.sans, fontSize: 12, color: colors.textSecondary }}>{taskPriorityLabel(task.priority)}</Text>
                  </> : null}
                  {task.description ? <Feather name="align-left" size={13} color={colors.textSecondary} /> : null}
                  {task.recurrence ? <Feather name="repeat" size={13} color={colors.textSecondary} /> : null}
                </View>
              </Tap>
            </View>;
          })}
        </View>;
      })}
    </ScrollView>
    {!creationCalendar && editableCalendars.length > 0 ? <Tap style={styles.fab} haptic="thump" accessibilityLabel="Create task" onPress={() => {
      const editable = calendars.filter(taskCalendarEditable);
      const target = editable.find(calendar => activeCals.has(calendar.id)) ?? editable[0];
      if (target) { newId.current = uuidv7(); setCreating(target.id); }
    }}><Text style={{ color: colors.controlOnFill, fontSize: 28, lineHeight: 30 }}>+</Text></Tap> : null}
    {creationCalendar ? <TaskEditorModal calendarID={creationCalendar} calendars={editableCalendars} onClose={() => { setCreating(undefined); if (widgetAdd) router.setParams({ widgetAdd: "" }); }} onSave={async draft => {
      const saved = await addTask({ ...draft, id: newId.current }, userId, { api: apiRef.current, scope });
      setPhaseFilter(saved.status);
      if (!activeCals.has(saved.calendarID)) toggleCal(saved.calendarID);
    }} /> : null}
    {detail ? <TaskDetailModal key={detail.id} task={detail} relatedTask={tasks.find(item => item.id === detail.relatedTo)} onOpenRelated={openDetail} calendar={detailCalendar} calendars={calendars} editable={detailEditable} scope={scope} busy={!!saving} onSaved={saved => { if (acceptTaskMutation(scope, detail.id, saved) && !saved) closeDetail(); }} onClose={closeDetail} onStatus={status => change(detail, { status })} onPriority={priority => change(detail, { priority })} /> : null}
    <OptionPicker visible={!!selected} title="Task status" options={phases} value={selected?.status} onSelect={value => change(selected, { status: value as TaskStatus })} onClose={() => setSelected(undefined)} />
    <CalendarWidgetSettingsModal kind="tasks" widgetId={widgetSettingsId} onClose={() => router.setParams({ tasksWidgetId: "" })} />
  </View>;
}
