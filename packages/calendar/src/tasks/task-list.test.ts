import assert from "node:assert/strict";
import { TaskSchema, type Task } from "@musubi/types";
import { dayStart } from "../view/days";
import { moveToToday, openTasks, taskList, taskSteps, type TaskList } from "./task-list";

const DAY = 86_400_000, HOUR = 3_600_000, PRAGUE = "Europe/Prague";
const sixth = Date.UTC(2027, 0, 6) / DAY, at = (offset: number, hour: number) => new Date(dayStart(sixth + offset, PRAGUE) + hour * HOUR);
const view = { now: at(0, 11.4).getTime(), timeZone: PRAGUE, providerOf: (task: Task) => (task.calendarID === "work" ? "google" : "caldav") };
const task = (id: string, over: Partial<Task> = {}): Task => TaskSchema.parse({ id, creatorID: "me", calendarID: "home", title: id, revision: 1, ...over });
const on = (offset: number): Partial<Task> => ({ start: new Date((sixth + offset) * DAY), isAllDay: true });
const ids = (list: TaskList) => Object.fromEntries(Object.entries(list).map(([group, tasks]) => [group, tasks.map(one => one.task.id).join()]));

// The board "Everything", with a task of each kind beside.
const board = [
  task("parcel", { start: at(0, 16.5) }),
  task("timesheet", { ...on(0), status: "completed", completedAt: at(0, 9) }),
  task("offer", { calendarID: "work", due: new Date(sixth * DAY), isAllDay: true }),
  task("offer-prices", { relatedTo: "offer", status: "completed", completedAt: at(-3, 9) }),
  task("offer-summary", { relatedTo: "offer" }),
  task("swimming", on(-2)),
  task("glasses", on(14)), task("insurance", on(9)),
  task("gift"), task("car"), task("hotel", { priority: 1 }),
  task("yesterday", { ...on(-1), status: "completed", completedAt: at(-1, 23.9) }),
  task("imported", { status: "completed" }),
  task("dropped", { ...on(0), status: "cancelled" }),
];
const list = taskList(board, view);
assert.deepEqual(ids(list), {
  left: "swimming", today: "offer,timesheet,parcel", later: "insurance,glasses", "no-date": "hotel,car,gift",
  done: "yesterday,dropped,imported",
});
assert.deepEqual(ids(taskList([...board].reverse(), view)), ids(list), "whatever order they come in");
assert.deepEqual([list.today[0].circle, list.today[0].stepsDone, list.today[0].steps.length], ["started", 1, 2]);
assert.equal(openTasks(list.today).length, 2);
assert.deepEqual(ids(taskList(board, { ...view, now: at(1, 0).getTime() })).left, "swimming,offer,parcel", "the next day the finished one is gone");

// A step without its parent stands alone, and one that is its own parent too.
assert.deepEqual([...taskSteps([task("a", { relatedTo: "unseen" }), task("b", { relatedTo: "b" }), task("c", { relatedTo: "d" }), task("d", { relatedTo: "c" }), task("e", { relatedTo: "c" })])]
  .map(([parent, steps]) => [parent, steps.map(step => step.id)]), [["c", ["e"]]]);

// Only mine move, a repeating one stays, and undo is what was there.
const left = [task("mine", on(-2)), task("theirs", { ...on(-2), creatorID: "eva" }), task("rule", { ...on(-2), recurrence: "RRULE:FREQ=DAILY" }), task("finished", { ...on(-2), status: "completed", completedAt: at(0, 9) })];
const moves = moveToToday(taskList(left, view).left, one => one.creatorID === "me", view);
assert.deepEqual(moves, [{
  taskID: "mine",
  patch: { start: new Date(sixth * DAY), due: null, isAllDay: true },
  undo: { start: new Date((sixth - 2) * DAY), due: null, isAllDay: true },
}]);

console.log("task list: ok");
