import { beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";
import { EventSchema } from "@musubi/types";
vi.mock("./TimeZonePicker", () => ({ TimeZonePicker: "TimeZonePicker" }));
vi.mock("@/components/ui/DateTimePicker", () => ({ DateTimePicker: "DateTimePicker" }));

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  close: vi.fn(),
  toast: vi.fn(),
  choose: vi.fn(),
  confirm: vi.fn(),
  reminders: vi.fn(),
  provider: undefined as string | undefined,
  role: "owner",
  calendars: () => ["calendar", "copy", "readable"].map(id => ({ id, creatorID: "owner", role: id === "readable" ? "viewer" : mocks.role, name: id, provider: mocks.provider })),
}));
vi.mock("zustand", async original => ({ ...await original<typeof import("zustand")>(), useStore: (store: { getState: () => unknown }) => store.getState() }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: () => {},
  useMemo: (fn: () => unknown) => fn(),
  useState: (value: unknown) => [value, vi.fn()],
}));
vi.mock("react-native", () => ({
  Text: "Text",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  View: "View",
  Linking: {},
  Platform: { OS: "android" },
}));
vi.mock("@/constants/theme", () => ({ colors: {}, fonts: {}, styles: {} }));
vi.mock("@/contexts/ServerContext", () => ({
  useServer: () => ({
    apiUrl: "https://home.example.test",
    authClient: {
      $fetch: mocks.request,
      useSession: () => ({ data: { user: { id: "owner" } } }),
    },
  }),
}));
vi.mock("@/hooks/useModalAnimation", () => ({
  useModalAnimation: () => ({ handleClose: mocks.close }),
}));
vi.mock("@/components/ui/ModalPortal", () => ({ ModalPortal: "Modal" }));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: "GestureDetector",
  GestureHandlerRootView: "GestureHandlerRootView",
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: "AnimatedView" },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Icon", Feather: "Icon" }));
vi.mock("@/components/ui/Tap", () => ({ Tap: "Tap" }));
vi.mock("@/components/Avatar", () => ({ Avatar: "Avatar" }));
vi.mock("./CalendarPickerModal", () => ({ default: "CalendarPickerModal" }));
vi.mock("@/components/ui/Toast", () => ({ showToast: mocks.toast }));
vi.mock("@/lib/confirm", () => ({
  chooseOption: mocks.choose,
  confirm: mocks.confirm,
}));
vi.mock("@/store/useCalendarsStore", () => ({
  useCalendarsStore: Object.assign(() => ({ calendars: mocks.calendars() }), {
    getState: () => ({ calendars: mocks.calendars() }),
  }),
}));
vi.mock("@/store/useSettingsStore", () => ({
  useSettingsStore: () => ({ timeFormat: "24h", dateFormat: "dmy" }),
}));
vi.mock("@/store/useAttendeesStore", () => ({
  useAttendeesStore: () => ({ byEvent: {}, setAttendees: vi.fn() }),
}));
vi.mock("@/services/eventsCache", () => ({
  cacheDeleteEvents: vi.fn(async () => {}),
  cacheUpsertEvents: vi.fn(async () => {}),
}));
vi.mock("@/services/federation", () => ({
  setHomeRequester: vi.fn(),
  remoteForCalendar: vi.fn(),
  fedFetch: vi.fn(),
}));
vi.mock("@/services/notifications", () => ({
  reminderRules: () => null,
  setReminderWriter: vi.fn(),
  cancelEventNotification: vi.fn(async () => {}),
  syncScheduledReminders: mocks.reminders,
}));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/store/useEventsStore", async (original) => {
  const actual = await original<typeof import("@/store/useEventsStore")>();
  return {
    useEventsStore: Object.assign(
      (selector = (state: ReturnType<typeof actual.useEventsStore.getState>): unknown => state) => selector(actual.useEventsStore.getState()),
      actual.useEventsStore,
    ),
  };
});

const { default: EventDetailModal } = await import("./EventDetailModal");
const { useEventsStore } = await import("@/store/useEventsStore");
const { endChanges, setChangeOwner } = await import("@/services/changes");
const { eventChanges, shownEvents } = await import("@/services/eventChanges");
const { useApi } = await import("@/services/api");
const { applySeriesEdit } = await import("@/lib/seriesEdit");
const master = EventSchema.parse({
  revision: 1,
  id: "event",
  creatorID: "owner",
  organizer: "owner",
  title: "Keep detail",
  color: "#7A8BA3",
  start: "2026-07-06T09:00:00Z",
  end: "2026-07-06T10:00:00Z",
  isAllDay: false,
  isCanceled: false,
  calendars: ["calendar"],
  originCalendarID: "calendar",
  recurrence: "RRULE:FREQ=WEEKLY",
});
const occurrence = {
  ...master,
  start: new Date("2026-07-20T09:00:00Z"),
  end: new Date("2026-07-20T10:00:00Z"),
};
function text(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<{ children?: ReactNode }>(node)
    ? text(node.props.children)
    : "";
}
function pressable(node: ReactNode, label: string): (() => void) | undefined {
  if (Array.isArray(node)) return node.map(child => pressable(child, label)).find(Boolean);
  if (!isValidElement<{ onPress?: () => void; children?: ReactNode }>(node))
    return;
  if (node.props.onPress && text(node) === label) return node.props.onPress;
  return pressable(node.props.children, label);
}
const deleteButton = (node: ReactNode) => pressable(node, "Delete");
beforeEach(() => {
  endChanges(); setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" });
  vi.clearAllMocks();
  mocks.provider = undefined;
  mocks.role = "owner";
  mocks.choose.mockReset();
  mocks.request.mockReset();
  useEventsStore.setState({ events: [master] });
  mocks.reminders.mockResolvedValue(undefined);
});
it.each([
  ["in its home", ["calendar", "copy"], "This removes the event from all calendars."],
  ["in its home and a calendar they only read", ["calendar", "readable"], "This removes the event from all calendars."],
  ["outside its home", ["copy"], "This removes the event from the calendars you can edit."],
])("says where deleting takes an event %s from", (_where, calendars, message) => {
  const event = { ...master, calendars, recurrence: null };
  useEventsStore.setState({ events: [event] });
  deleteButton(EventDetailModal({ visible: true, event, onClose: mocks.close, onEdit: vi.fn() }))!();
  expect(mocks.confirm.mock.lastCall![0].message).toBe(message);
});
it.each(["denied", "unknown", "unsupported"])(
  "native scope callback serializes all steps but never persists intent after %s",
  async (reason) => {
    const api = useApi();
    const message = `This recurrence operation is ${reason}. No changes were saved.`;
    mocks.choose.mockImplementation((_title, _message, options) =>
      options[0].onPress(),
    );
    mocks.request.mockImplementation(async (_url, options) => {
      const body = JSON.parse(options.body);
      expect(options.method).toBe("PATCH");
      expect(body.scopeEdit.updates).toHaveLength(1);
      expect(body.scopeEdit.creates[0].title).toBe("Draft survives refusal");
      expect(useEventsStore.getState().events[0]).not.toHaveProperty(
        "scopeEdit",
      );
      return { error: { status: 403, error: message, reason }, data: null };
    });
    const edited = { ...occurrence, title: "Draft survives refusal" };
    await expect(
      applySeriesEdit({
        edited,
        master,
        occurrence,
        addEvent: (event) => useEventsStore.getState().addEvent(event, api),
        updateEvent: (event) =>
          useEventsStore.getState().updateEvent(event, api),
      }),
    ).rejects.toThrow(message);
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(edited.title).toBe("Draft survives refusal");
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.reminders).not.toHaveBeenCalled();
    expect(useEventsStore.getState().events).toEqual([master]);
  },
);

for (const scope of [
  "This event only",
  "This and following events",
  "All events",
  "plain",
]) {
  it.each(["denied", "unknown", "unsupported", "success"])(
    `real native ${scope} callback answers for %s`,
    async (reason) => {
      if (scope === "plain") useEventsStore.setState({ events: [{ ...master, recurrence: null }] });
      let complete!: (value: unknown) => void;
      mocks.request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      const button = deleteButton(
        EventDetailModal({
          visible: true,
          event:
            scope === "plain"
              ? { ...occurrence, recurrence: null }
              : occurrence,
          onClose: mocks.close,
          onEdit: vi.fn(),
        }),
      );
      expect(button).toBeDefined();
      button!();
      const callback =
        scope === "plain"
          ? mocks.confirm.mock.lastCall![1]
          : mocks.choose.mock.lastCall![2].find(
              (option: { label: string }) => option.label === scope,
            ).onPress;
      const pending = callback();
      await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
      const deletion = ["plain", "All events"].includes(scope);
      // A whole deletion is shown at once, but only on the screen.
      if (deletion) await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledOnce());
      else expect(mocks.close).not.toHaveBeenCalled();
      expect(shownEvents()).toHaveLength(deletion ? 0 : 1);
      expect(useEventsStore.getState().events).toHaveLength(1);
      expect(mocks.reminders).not.toHaveBeenCalled();
      const message = `Event writing is ${reason}. No changes were saved.`;
      const options = mocks.request.mock.lastCall![1];
      const { scopeEdit, ...update } = JSON.parse(options.body);
      expect(options.method).toBe(deletion ? "DELETE" : "PATCH");
      if (deletion) expect(scopeEdit).toBeUndefined();
      else {
        expect(scopeEdit).toEqual({ updates: [update], creates: [] });
        expect(useEventsStore.getState().events[0]).not.toHaveProperty(
          "scopeEdit",
        );
      }
      complete(
        reason === "success"
          ? {
              error: null,
              data: deletion
                ? { id: master.id, calendars: [], removed: true }
                : master,
            }
          : {
              error: {
                status: 403,
                error: message,
                reason,
                capability: "event-write",
              },
              data: null,
            },
      );
      await pending;
      if (deletion) await vi.waitFor(() => expect(eventChanges.store.getState().state.ops.some((op) => op.state === "sending")).toBe(false));
      const failed = eventChanges.failed(eventChanges.store.getState().state);
      if (reason === "success") {
        expect(failed).toEqual([]);
        expect(mocks.close).toHaveBeenCalledOnce();
        expect(mocks.toast).not.toHaveBeenCalled();
        expect(mocks.reminders).toHaveBeenCalledTimes(deletion ? 0 : 2);
      } else {
        expect(mocks.reminders).not.toHaveBeenCalled();
        if (deletion) {
          expect(failed).toEqual([{ item: expect.objectContaining({ id: master.id }), op: expect.objectContaining({ patch: null, reason: message, state: "refused" }) }]);
          expect(shownEvents()).toHaveLength(1);
        } else {
          expect(mocks.close).not.toHaveBeenCalled();
          expect(mocks.toast).toHaveBeenCalledWith({ message });
        }
        expect(useEventsStore.getState().events[0]?.title).toBe(master.title);
      }
    },
  );
}

for (const reconciliation of [
  "other-removal",
  "full-unchanged-target",
] as const) {
  it(`B deletion cleans up cache and reminders only when it is confirmed, despite ${reconciliation} of A`, async () => {
    const { cacheDeleteEvents } = await import("@/services/eventsCache");
    const { cancelEventNotification } = await import(
      "@/services/notifications"
    );
    const target = { ...master, recurrence: null };
    const other = { ...target, id: "other" };
    useEventsStore.setState({ events: [other, target] });
    let complete!: (value: unknown) => void;
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    deleteButton(
      EventDetailModal({
        visible: true,
        event: target,
        onClose: mocks.close,
        onEdit: vi.fn(),
      }),
    )!();
    const pending = mocks.confirm.mock.lastCall![1]();
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
    if (reconciliation === "other-removal")
      await useEventsStore
        .getState()
        .localRemoveEvent({ ...other, revision: 3 });
    else useEventsStore.getState().loadEvents([target]);
    vi.mocked(cacheDeleteEvents).mockClear();
    vi.mocked(cancelEventNotification).mockClear();
    await pending;
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(shownEvents()).toEqual([]);
    expect(useEventsStore.getState().events.map((event) => event.id)).toEqual([target.id]);
    expect(cacheDeleteEvents).not.toHaveBeenCalled();
    expect(cancelEventNotification).not.toHaveBeenCalled();
    complete({
      data: { id: target.id, removed: true, calendars: [], revision: 2 },
      error: null,
    });
    await vi.waitFor(() => expect(useEventsStore.getState().events).toEqual([]));
    expect(cacheDeleteEvents).toHaveBeenCalledWith([target.id]);
    expect(cancelEventNotification).toHaveBeenCalledWith(target.id);
  });
}

it("asks the scope before deleting a detached occurrence and submits only that occurrence", async () => {
  const { resolveEventTimeEdit } = await import("@musubi/calendar");
  const known = { ...master, id: "00000000-0000-4000-8000-000000000161", ...resolveEventTimeEdit({ kind: "zoned", timeZone: "Europe/Prague", startLocal: "2026-07-06T11:00:00", endLocal: "2026-07-06T12:00:00" }) };
  const child = { ...known, id: "00000000-0000-4000-8000-000000000162", seriesID: known.id, originalStart: { kind: "instant" as const, value: "2026-07-20T09:00:00.000Z" }, recurrence: null, revision: 5 };
  useEventsStore.setState({ events: [known, child] });
  const apply = vi.spyOn(useEventsStore.getState(), "applyEventScope").mockResolvedValue(undefined);
  try {
    deleteButton(EventDetailModal({ visible: true, event: child, onClose: mocks.close, onEdit: vi.fn() }))!();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.choose).toHaveBeenCalledWith("Delete recurring event", undefined, expect.any(Array));
    const choices = mocks.choose.mock.lastCall![2] as { label: string; onPress: () => Promise<void> }[];
    await choices.find(choice => choice.label === "This event only")!.onPress();
    expect(apply).toHaveBeenCalledWith(known, expect.objectContaining({ action: "delete", scope: "occurrence", expectedRevision: 1, expectedOccurrenceRevision: 5, originalStart: child.originalStart }), expect.anything());
    expect(mocks.close).toHaveBeenCalledOnce();
  } finally { apply.mockRestore(); }
});

it("reads provider settings from the event's federated source without a write", async () => {
  const { useApi } = await import("@/services/api");
  const { remoteForCalendar, fedFetch } = await import("@/services/federation");
  const remote = { id: "connection", server: "https://peer.example.test", label: "Peer", userID: "shadow" };
  vi.mocked(remoteForCalendar).mockReturnValue(remote);
  vi.mocked(fedFetch).mockResolvedValue({ state: null });
  try {
    expect(await useApi().getProviderEventState(master)).toEqual({ state: null });
    expect(fedFetch).toHaveBeenCalledWith(remote, `/api/v1/events/${master.id}/provider-state`, { method: "GET" });
    expect(mocks.request).not.toHaveBeenCalled();
  } finally { vi.mocked(remoteForCalendar).mockReset(); vi.mocked(fedFetch).mockReset(); }
});

it("queues only the exact provider reminder intent at the event's federated origin", async () => {
  const { useApi } = await import("@/services/api");
  const { remoteForCalendar, fedFetch } = await import("@/services/federation");
  const remote = { id: "connection", server: "https://peer.example.test", label: "Peer", userID: "shadow" };
  const request = { operationID: "00000000-0000-4000-8000-000000000014", expectedRevision: 7, expectedStateVersion: "a".repeat(64), provider: "google" as const, reminders: { useDefault: true as const } };
  const receipt = { operationID: request.operationID, replayed: false, status: "pending", localCommitted: true };
  vi.mocked(remoteForCalendar).mockReturnValue(remote);
  vi.mocked(fedFetch).mockResolvedValue(receipt);
  try {
    expect(await useApi().editProviderReminders(master, request)).toEqual(receipt);
    expect(fedFetch).toHaveBeenCalledWith(remote, `/api/v1/events/${master.id}/provider-reminders`, { method: "POST", body: JSON.stringify(request) });
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.reminders).not.toHaveBeenCalled();
  } finally { vi.mocked(remoteForCalendar).mockReset(); vi.mocked(fedFetch).mockReset(); }
});


it("offers only occurrence and whole-series deletion for Outlook", () => {
  mocks.provider = "microsoft";
  const button = deleteButton(EventDetailModal({ visible: true, event: occurrence, onClose: mocks.close, onEdit: vi.fn() }));
  expect(button).toBeDefined();
  button!();
  expect(mocks.choose.mock.calls[0][2].map((option: { label: string }) => option.label)).toEqual(["This event only", "All events"]);
  expect(mocks.request).not.toHaveBeenCalled();
});
it("offers a viewer the edit of their own event without a home, but no removal", () => {
  mocks.role = "viewer";
  const shown = (event: typeof master) => {
    const view = EventDetailModal({ visible: true, event, onClose: mocks.close, onEdit: vi.fn() });
    return { edit: !!pressable(view, "Edit"), remove: !!deleteButton(view) };
  };
  expect(shown(master)).toEqual({ edit: false, remove: false });
  // The person signed in is "owner".
  expect(shown({ ...master, originCalendarID: null })).toEqual({ edit: true, remove: false });
  expect(shown({ ...master, originCalendarID: null, creatorID: "other" })).toEqual({ edit: false, remove: false });
});
