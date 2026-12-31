import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarSchema, TaskSchema, EventMutationError, type Task } from "@musubi/types";
import type { Op } from "@musubi/optimistic";
import { UnsavedNote } from "@/components/UnsavedNote";
import type { Unsaved } from "@/store/useEventDetailStore";
import { TaskEditorModal, withTaskAllDay } from "./TaskEditorModal";

const h = vi.hoisted(() => ({
  slots: [] as unknown[], index: 0, platform: "android", timeFormat: "24h", save: vi.fn(), close: vi.fn(),
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = h.index++;
    if (!(index in h.slots)) h.slots[index] = typeof initial === "function" ? initial() : initial;
    return [h.slots[index], (value: unknown) => { h.slots[index] = typeof value === "function" ? value(h.slots[index]) : value; }];
  },
  useRef: (initial: unknown) => {
    const index = h.index++;
    return h.slots[index] ??= { current: initial };
  },
}));
vi.mock("react-native", () => ({
  Platform: { get OS() { return h.platform; } },
  ScrollView: "ScrollView", Switch: "Switch", Text: "Text", TextInput: "TextInput", View: "View",
}));
vi.mock("@/components/ui/DateTimePicker", () => ({ DateTimePicker: "DateTimePicker" }));
vi.mock("@expo/vector-icons", () => ({ Feather: "Feather" }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@/components/ui/ModalPortal", () => ({ ModalPortal: "ModalPortal" }));
vi.mock("@/components/ui/BottomSheetFrame", () => ({ BottomSheetFrame: "BottomSheetFrame" }));
vi.mock("@/components/calendar/ProviderIcon", () => ({ ProviderIcon: "ProviderIcon" }));
vi.mock("@/components/ui/Btn", () => ({ Btn: "Btn" }));
vi.mock("@/components/ui/ErrorText", () => ({ ErrorText: "ErrorText" }));
vi.mock("@/components/ui/Tap", () => ({ Tap: "Tap" }));
vi.mock("@/hooks/useModalAnimation", () => ({ useModalAnimation: (_visible: boolean, close: () => void) => ({ handleClose: close }) }));
vi.mock("@/constants/theme", () => ({ colors: {}, fonts: {}, styles: {}, switchColors: () => ({}) }));
vi.mock("@/store/useSettingsStore", () => ({
  useSettingsStore: (selector: (state: { dateFormat: string; timeFormat: string }) => unknown) => selector({ dateFormat: "ymd", timeFormat: h.timeFormat }),
}));

const google = CalendarSchema.parse({ role: "owner", id: "google", creatorID: "owner", name: "Google Tasks", color: "red", provider: "google", supportsTasks: true, members: [] });
const personal = CalendarSchema.parse({ role: "owner", id: "personal", creatorID: "owner", name: "Personal", color: "red", members: [] });
type Props = {
  children?: ReactNode; header?: ReactNode; accessibilityLabel?: string; label?: string;
  value?: Date | string; presentation?: string; is24Hour?: boolean; editable?: boolean; disabled?: boolean; accessibilityRole?: string;
  onPress: () => void; onChangeText: (value: string) => void;
  onValueChange: (...args: unknown[]) => void;
};
function nodes(node: ReactNode): { type: unknown; props: Props }[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Props>(node)) return [];
  return [{ type: node.type, props: node.props }, ...nodes(node.props.header), ...nodes(node.props.children)];
}
function render(task?: Task, calendarID = google.id, unsaved?: Unsaved) {
  h.index = 0;
  return TaskEditorModal({ task, unsaved, calendarID, calendars: [google, personal], onSave: h.save, onClose: h.close });
}
function control(tree: ReactNode, label: string) {
  const node = nodes(tree).find(node => node.props.accessibilityLabel === label || node.props.label === label);
  expect(node, `Missing control: ${label}`).toBeDefined();
  return node!.props;
}
function picker(tree: ReactNode) { return nodes(tree).find(node => node.type === "DateTimePicker")!.props; }
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
beforeEach(() => { h.slots = []; h.index = 0; h.platform = "android"; h.timeFormat = "24h"; vi.clearAllMocks(); h.save.mockResolvedValue(undefined); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe.each(["Europe/Prague", "America/Los_Angeles"])("native task dates in %s", timezone => {
  beforeEach(() => vi.stubEnv("TZ", timezone));

  it.each([0, 8])("creates a date-only Google due date in month %s", async month => {
    expect(new Date(2026, 8, 25).getTimezoneOffset()).toBe(timezone === "Europe/Prague" ? -120 : 420);
    control(render(), "Task title").onChangeText("Book train tickets");
    control(render(), "due date").onPress();
    picker(render()).onValueChange({}, new Date(2026, month, 25));
    const tree = render();
    expect(nodes(tree).some(node => node.props.accessibilityLabel === "due time")).toBe(false);
    expect(nodes(tree).some(node => node.props.accessibilityLabel === "All-day task")).toBe(false);
    control(tree, "Create").onPress();
    await settle();
    expect(h.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "Book train tickets", isAllDay: true, due: new Date(Date.UTC(2026, month, 25)),
    }));
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("preserves and clears the imported Google date", async () => {
    const task = TaskSchema.parse({ revision: 1, id: "task", creatorID: "owner", calendarID: google.id, title: "Tickets", due: new Date("2026-09-25T00:00:00Z"), isAllDay: true });
    control(render(task), "due date").onPress();
    const value = picker(render(task)).value as Date;
    expect([value.getFullYear(), value.getMonth(), value.getDate()]).toEqual([2026, 8, 25]);
    picker(render(task)).onValueChange({}, new Date(2026, 8, 26));
    control(render(task), "Save").onPress();
    await settle();
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ due: new Date("2026-09-26T00:00:00Z"), isAllDay: true }));
    h.slots = [];
    control(render(task), "Clear due").onPress();
    control(render(task), "Save").onPress();
    await settle();
    expect(h.save).toHaveBeenLastCalledWith(expect.objectContaining({ due: null }));
  });

  it("normalizes an older timed Google draft even when only its title changes", async () => {
    const task = TaskSchema.parse({ revision: 1, id: "task", creatorID: "owner", calendarID: google.id, title: "Tickets", due: new Date(2026, 8, 25), isAllDay: false });
    control(render(task), "Task title").onChangeText("Updated tickets");
    control(render(task), "Save").onPress();
    await settle();
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ title: "Updated tickets", due: new Date("2026-09-25T00:00:00Z"), isAllDay: true }));
  });

  it("keeps the day when switching a timed draft to Google and back", async () => {
    const draw = () => render(undefined, personal.id);
    control(draw(), "Task title").onChangeText("Tickets");
    control(draw(), "due date").onPress();
    picker(draw()).onValueChange({}, new Date(2026, 8, 25));
    expect(nodes(draw()).some(node => node.props.accessibilityLabel === "due time")).toBe(true);
    control(draw(), "Google Tasks calendar").onPress();
    control(draw(), "due date").onPress();
    expect((picker(draw()).value as Date).getDate()).toBe(25);
    picker(draw()).onValueChange({}, new Date(2026, 8, 25));
    control(draw(), "Personal calendar").onPress();
    control(draw(), "All-day task").onValueChange(false);
    expect(nodes(draw()).some(node => node.props.accessibilityLabel === "due time")).toBe(true);
    control(draw(), "Create").onPress();
    await settle();
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ calendarID: personal.id, due: new Date(2026, 8, 25), isAllDay: false }));
  });

  it("turns the task's extra dates into days and back in the device's zone", () => {
    const draft = { calendarID: "c", title: "t", status: "needs-action" as const, percentComplete: 0, priority: 0, isAllDay: false, due: new Date(2026, 9, 19, 18), recurrence: "RRULE:FREQ=WEEKLY;COUNT=2\nRDATE:20261026T233000Z" };
    const allDay = withTaskAllDay(draft, true);
    expect(allDay.recurrence).toBe(`RRULE:FREQ=WEEKLY;COUNT=2\nRDATE:${timezone === "Europe/Prague" ? "20261027" : "20261026"}T000000Z`);
    expect(withTaskAllDay(allDay, false).recurrence).toBe(`RRULE:FREQ=WEEKLY;COUNT=2\nRDATE:${timezone === "Europe/Prague" ? "20261026T230000Z" : "20261026T070000Z"}`);
  });

  it("opens an empty all-day date on today in the local zone near UTC midnight", () => {
    vi.useFakeTimers();
    // In Prague this is still the previous UTC day; in Los Angeles it is already the next.
    const now = new Date(2026, 8, 25, timezone === "Europe/Prague" ? 0 : 23, 30);
    vi.setSystemTime(now);
    const task = TaskSchema.parse({ revision: 1, id: "task", creatorID: "owner", calendarID: personal.id, title: "Undated", isAllDay: true });
    control(render(task), "due date").onPress();
    const value = picker(render(task)).value as Date;
    expect([value.getFullYear(), value.getMonth(), value.getDate()]).toEqual([2026, 8, 25]);
  });
});

it.each(["android", "ios"])("keeps the native date picker presentation on %s", platform => {
  h.platform = platform;
  control(render(), "due date").onPress();
  expect(picker(render()).presentation).toBe(platform === "ios" ? "inline" : "dialog");
});

it.each(["12h", "24h"])("uses the app's %s setting for native task time entry", timeFormat => {
  h.timeFormat = timeFormat;
  const task = TaskSchema.parse({ revision: 1, id: "timed", creatorID: "owner", calendarID: personal.id, title: "Review", due: new Date(2026, 8, 25, 14, 30) });
  control(render(task), "due time").onPress();
  expect(picker(render(task)).is24Hour).toBe(timeFormat === "24h");
});

it("locks the open picker while saving, like the other task controls", () => {
  h.save.mockReturnValue(new Promise(() => {}));
  control(render(), "Task title").onChangeText("Tickets");
  control(render(), "due date").onPress();
  control(render(), "Create").onPress();
  expect(nodes(render()).some(node => node.type === "DateTimePicker")).toBe(false);
});


describe.each([["Europe/Prague", false], ["Europe/London", true], ["UTC", true]] as const)("an all-day switch of a task with extra dates in %s", (timezone, kept) => {
  beforeEach(() => vi.stubEnv("TZ", timezone));

  it("sends the dates as this zone turns them, and keeps a draft it cannot turn", async () => {
    const task = TaskSchema.parse({ revision: 1, id: "task", creatorID: "owner", calendarID: personal.id, title: "Water", isAllDay: true, due: new Date("2026-10-19T00:00:00Z"), recurrence: "RDATE:20261116T000000Z" });
    control(render(task), "All-day task").onValueChange(false);
    control(render(task), "Save").onPress(); await settle();
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ isAllDay: false, recurrence: kept ? task.recurrence : "RDATE:20261115T230000Z" }));
    h.slots = []; h.save.mockClear();
    const period = TaskSchema.parse({ ...task, recurrence: "RDATE;VALUE=PERIOD:20261116T000000Z/PT1H" });
    control(render(period), "All-day task").onValueChange(false);
    control(render(period), "Save").onPress(); await settle();
    expect(h.save).not.toHaveBeenCalled();
    expect(nodes(render(period)).find(node => node.type === "ErrorText")?.props.children)
      .toBe("Musubi could not move this task's extra dates in your time zone. Switch it back to save your other changes.");
  });
});

it("keeps the title draft open after an explicit 426 upgrade rejection", async () => {
  h.save.mockRejectedValue(EventMutationError.from({
    error: "Update Musubi to save tasks. Your task changes have not been saved.",
    code: "task-client-upgrade-required", localCommitted: false,
  }));
  control(render(), "Task title").onChangeText("Keep this draft");
  control(render(), "Create").onPress(); await settle();
  const tree = render();
  expect(h.close).not.toHaveBeenCalled();
  expect(control(tree, "Task title").value).toBe("Keep this draft");
  expect(control(tree, "Task title").editable).toBe(true);
  expect(nodes(tree).find(node => node.type === "ErrorText")?.props.children)
    .toBe("Update Musubi to save tasks. Your task changes have not been saved.");
});

it("keeps a malformed acknowledgement draft and unlocks saving for a deliberate retry", async () => {
  h.save.mockRejectedValue(new Error("The server did not confirm the change. Try again."));
  control(render(), "Task title").onChangeText("Retry the same task");
  control(render(), "Create").onPress(); await settle();
  expect(h.close).not.toHaveBeenCalled();
  expect(control(render(), "Task title").value).toBe("Retry the same task");
  h.save.mockResolvedValue(undefined);
  control(render(), "Create").onPress(); await settle();
  expect(h.save).toHaveBeenCalledTimes(2);
  expect(h.close).toHaveBeenCalledOnce();
});

describe("a refused change of an older version", () => {
  beforeEach(() => vi.stubEnv("TZ", "Europe/Prague"));
  const saved = TaskSchema.parse({
    revision: 3, id: "task", creatorID: "owner", calendarID: personal.id, title: "Call", recurrence: "RRULE:FREQ=WEEKLY",
    start: new Date("2026-09-25T08:00:00Z"), due: new Date("2026-09-25T09:00:00Z"),
  });
  const refused = (patch: Op["patch"]): Unsaved => ({ fields: [{ label: "Priority", mine: "High", name: "priority" }], op: { patch } as Op });
  async function savedFrom(unsaved: Unsaved, task = saved) {
    const tree = render(task, personal.id, unsaved);
    control(tree, "Save").onPress();
    await settle();
    return { draft: h.save.mock.calls[0][0], tree };
  }

  it("is in the form, with a note of what is not saved", async () => {
    const unsaved = refused({ description: "Ask about it", priority: 1, title: "Call Eva" });
    const { draft, tree } = await savedFrom(unsaved);
    expect([control(tree, "Task title").value, control(tree, "Task notes").value]).toEqual(["Call Eva", "Ask about it"]);
    expect(nodes(tree).find(({ type }) => type === UnsavedNote)?.props).toEqual({ fields: unsaved.fields });
    expect(draft).toMatchObject({ description: "Ask about it", due: saved.due, expectedRevision: 3, priority: 1, title: "Call Eva" });
  });

  it("brings its dates, but not what the older version made of the repetition", async () => {
    const { draft } = await savedFrom(refused({
      time: { due: "2026-09-26T00:00:00.000Z", isAllDay: true, recurrence: "RRULE:FREQ=DAILY", start: null },
    }));
    expect(draft).toMatchObject({ due: new Date("2026-09-26T00:00:00Z"), isAllDay: true, recurrence: saved.recurrence, start: null, title: "Call" });
  });

  const allDay = { time: { due: "2026-09-25T00:00:00.000Z", isAllDay: true, recurrence: "RDATE:20260928T223000Z", start: null } };

  it("turns the task's extra dates with its all-day switch", async () => {
    const { draft } = await savedFrom(refused(allDay), TaskSchema.parse({ ...saved, recurrence: "RDATE:20260928T223000Z" }));
    expect(draft).toMatchObject({ isAllDay: true, recurrence: "RDATE:20260929T000000Z" });
  });

  it("keeps the form open when the extra dates cannot be turned", async () => {
    const task = TaskSchema.parse({ ...saved, recurrence: "RDATE;VALUE=PERIOD:20260928T223000Z/PT1H" });
    control(render(task, personal.id, refused(allDay)), "Save").onPress(); await settle();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.close).not.toHaveBeenCalled();
    expect(nodes(render(task, personal.id, refused(allDay))).find(node => node.type === "ErrorText")?.props.children)
      .toBe("Musubi could not move this task's extra dates in your time zone. Switch it back to save your other changes.");
  });
});
