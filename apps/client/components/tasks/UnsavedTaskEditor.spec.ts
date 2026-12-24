import { beforeEach, expect, it, vi } from "vitest";
import { CalendarSchema, TaskSchema, type TaskUpdate } from "@musubi/types";
import type { ReactElement } from "react";
import { changesServer, refuse } from "@/test/changesServer";

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useEffect: (run: () => void) => { run(); }, useState: (value: unknown) => [value, vi.fn()] }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("zustand", async (original) => ({ ...await original<typeof import("zustand")>(), useStore: (store: { getState: () => unknown }) => store.getState() }));
vi.mock("./TaskEditorModal", () => ({ TaskEditorModal: "TaskEditorModal" }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({
  apiUrl: "https://home.test", authClient: { $fetch: h.fetch, useSession: () => ({ data: { user: { id: "me" } } }) },
}) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ setReminderWriter: vi.fn() }));
vi.mock("@/services/tasksCache", () => ({ cacheDeleteTasks: vi.fn(), cacheGetTasks: () => null, cacheSetTasks: vi.fn() }));

const { useApi } = await import("@/services/api");
const { endChanges, setChangeOwner } = await import("@/services/changes");
const { taskChanges, updateTask } = await import("@/services/taskChanges");
const { resetTaskCollection, startTaskCollectionSync, taskCollectionScope } = await import("@/services/taskCollection");
const { useCalendarsStore } = await import("@/store/useCalendarsStore");
const { resetEventModalSnapshots, useUnsavedTaskStore } = await import("@/store/useEventDetailStore");
const { useTasksStore } = await import("@/store/useTasksStore");
const { UnsavedTaskEditor } = await import("./UnsavedTaskEditor");

const calendar = CalendarSchema.parse({ color: "red", creatorID: "me", id: "00000000-0000-4000-8000-000000000001", members: [], name: "Home", role: "owner" });
const task = TaskSchema.parse({ calendarID: calendar.id, creatorID: "me", id: "11111111-1111-4111-8111-111111111111", revision: 1, title: "Call" });
const scope = taskCollectionScope("https://home.test", "me");
const server = changesServer("task");
const failed = () => taskChanges.failed(taskChanges.store.getState().state);

type Editor = { onClose: () => void; onSave: (draft: TaskUpdate) => Promise<void>; task: typeof task };
/** What the person has open, or nothing. */
function editor(): Editor | undefined {
  const host = UnsavedTaskEditor() as ReactElement<object> | null;
  return host ? (host.type as (props: object) => ReactElement<Editor>)(host.props).props : undefined;
}

beforeEach(async () => {
  setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" }); endChanges();
  server.reset(); resetTaskCollection(); resetEventModalSnapshots();
  h.fetch.mockImplementation(server.fetch);
  server.rows.set(task.id, JSON.parse(JSON.stringify(task)));
  useCalendarsStore.setState({ calendars: [calendar] });
  startTaskCollectionSync(scope, { getTasks: async () => [task], syncProviderCalendars: async () => undefined } as never);
  await vi.waitFor(() => expect(useTasksStore.getState()).toMatchObject({ refreshing: false, status: "ready" }));
  server.next = [refuse(400)];
  await updateTask(task, { ...task, title: "Call Eva" }, { api: useApi(), scope }, { keep: true }).catch(() => {});
  useUnsavedTaskStore.getState().open({ fields: [], op: failed()[0].op });
});

it("saves the entered values and lets go of the refused change", async () => {
  await editor()!.onSave({ ...task, title: "Call Eva" });
  expect([server.rows.get(task.id)!.title, failed()]).toEqual(["Call Eva", []]);
});

it("lets go of the refused change when the person puts the saved value back", async () => {
  await editor()!.onSave({ ...task });
  expect([server.rows.get(task.id)!.title, failed()]).toEqual(["Call", []]);
});

it("keeps the refused change when the editor is closed", () => {
  editor()!.onClose();
  expect([editor(), failed().length]).toEqual([undefined, 1]);
});

it.each([
  ["task", () => useTasksStore.setState({ tasks: [] }), () => useTasksStore.setState({ tasks: [task] })],
  ["calendar", () => useCalendarsStore.setState({ calendars: [] }), () => { useCalendarsStore.setState({ calendars: [calendar] }); useTasksStore.setState({ tasks: [task] }); }],
])("closes when the %s is gone, and stays closed when it returns", (_what, leave, comeBack) => {
  expect(editor()).toBeDefined();
  leave();
  expect(editor()).toBeUndefined();
  comeBack();
  expect([editor(), failed().length]).toEqual([undefined, 1]);
  useUnsavedTaskStore.getState().open({ fields: [], op: failed()[0].op });
  expect(editor()).toBeDefined();
});

it("shows nothing after a sign-out", () => {
  resetEventModalSnapshots();
  expect(editor()).toBeUndefined();
});
