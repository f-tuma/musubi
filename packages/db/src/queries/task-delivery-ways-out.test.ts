import assert from "node:assert/strict";
import { TaskDeliveryActionSchema, TaskDeliveryTargetSchema } from "@musubi/types";
import { recordedTaskState, TASK_DELIVERY_RECORDED_STATES, TASK_OUTBOX_ERROR_CODES } from "./task-delivery-codes";
import { TASK_DELIVERY_CAPTURES, TASK_DELIVERY_IMPOSSIBLE, taskDeliveryWay, type TaskDeliveryFacts } from "./task-delivery-actions";

// Every stored delivery row, as the product of every value each fact can take
// (statuses and operations from the types, codes from the writers), ends: it
// is settled, ends by itself, offers the person at least one action, or is
// refused by a named rule of the function. The database test
// (task_delivery_actions.integration.test.ts) runs each offered action.
const statuses = TaskDeliveryTargetSchema.shape.status.options, operations = TaskDeliveryTargetSchema.shape.action.options;
const settled: readonly string[] = ["completed", "not-needed", "cancelled"], automatic: readonly string[] = ["pending", "attempting", "retry"];
const flags = [false, true] as const;
const counts: Record<string, number> = {};
const reachable = new Set<string>();
for (const action of operations) for (const status of statuses) for (const errorCode of [null, ...TASK_OUTBOX_ERROR_CODES]) for (const uncertain of flags)
  for (const snapshot of flags) for (const address of flags) for (const home of flags) for (const linked of flags) for (const capture of TASK_DELIVERY_CAPTURES) for (const content of flags) for (const unseenDates of flags) for (const addressedByUid of flags) {
    const facts: TaskDeliveryFacts = { action, status, errorCode, uncertain, snapshot, address, home, linked, capture, content, unseenDates, addressedByUid };
    const way = taskDeliveryWay(facts), label = JSON.stringify(facts);
    counts[way.end] = (counts[way.end] ?? 0) + 1;
    assert.equal(way.end === "settled", settled.includes(status), `${label}: only an ended status is settled`);
    if (automatic.includes(status) && way.end !== "impossible") assert.equal(way.end, "automatic", `${label}: a queued change runs by itself`);
    if (way.end === "impossible") assert.ok(Object.hasOwn(TASK_DELIVERY_IMPOSSIBLE, way.rule), `${label}: refused by a named rule`);
    if (way.end === "person") {
      assert.ok(way.actions.length > 0 && new Set(way.actions).size === way.actions.length, `${label}: at least one action, each once`);
      for (const offered of way.actions) assert.ok(TaskDeliveryActionSchema.options.includes(offered), label);
    }
    if (way.end !== "impossible") reachable.add(`${status} ${errorCode} ${uncertain}`);
  }
// The rules refuse only what no writer stores: every recorded state can occur.
assert.deepEqual(TASK_DELIVERY_RECORDED_STATES.filter(state => !reachable.has(`${state.status} ${state.errorCode} ${state.uncertain}`)), [], "every recorded state is reachable");
assert.deepEqual(TASK_OUTBOX_ERROR_CODES.filter(code => !TASK_DELIVERY_RECORDED_STATES.some(state => state.errorCode === code)), [], "every recorded code has a state");
console.log(`ok delivery rows: ${Object.entries(counts).map(([end, count]) => `${count} ${end}`).join(", ")}`);

// The way each reviewed state ends, fixed: the product above proves that
// every row has a way out, these that it is the right one.
const linkedGoogle: TaskDeliveryFacts = { action: "create", status: "not-written", errorCode: "task-write-failed", uncertain: false, snapshot: false, address: false,
  home: false, linked: true, capture: "current", content: true, unseenDates: false, addressedByUid: false };
const datesEdit: TaskDeliveryFacts = { action: "update", status: "blocked", errorCode: "task-unseen-dates", uncertain: false, snapshot: false, address: true,
  home: true, linked: true, capture: "current", content: true, unseenDates: true, addressedByUid: true };
const expected: [string, TaskDeliveryFacts, ReturnType<typeof taskDeliveryWay>][] = [
  ["a CREATE whose answer was lost, its address unknown", { ...linkedGoogle, status: "unconfirmed", errorCode: "task-create-unconfirmed", uncertain: true }, { end: "person", actions: ["remove", "resend"] }],
  ["a CREATE whose answer gave an address", { ...linkedGoogle, status: "unconfirmed", errorCode: "task-create-unconfirmed", uncertain: true, address: true }, { end: "person", actions: ["remove", "resend"] }],
  ["a certain CREATE that holds an address", { ...linkedGoogle, address: true }, { end: "person", actions: ["remove", "resend"] }],
  ["a CREATE that may have written, its task unlinked", { ...linkedGoogle, status: "unconfirmed", errorCode: "task-create-unconfirmed", uncertain: true, linked: false }, { end: "person", actions: ["remove"] }],
  ["a refused CREATE", linkedGoogle, { end: "person", actions: ["retry"] }],
  ["a refused CREATE holding a snapshot from a pull", { ...linkedGoogle, snapshot: true }, { end: "person", actions: ["retry"] }],
  ["a refused CREATE, its task unlinked", { ...linkedGoogle, linked: false }, { end: "person", actions: ["drop"] }],
  ["a CREATE whose answer was lost, its calendar disconnected", { ...linkedGoogle, status: "blocked", errorCode: "destination-disconnected", uncertain: true, linked: false, capture: "disconnected" }, { end: "person", actions: ["drop"] }],
  ["a delete in conflict at a linked calendar", { ...linkedGoogle, action: "delete", status: "conflict", errorCode: "task-provider-conflict", address: true, linked: false }, { end: "person", actions: ["drop"] }],
  ["an edit refused for unseen dates, with the dates", datesEdit, { end: "person", actions: ["apply", "discard"] }],
  ["an edit refused for unseen dates, without the dates", { ...datesEdit, unseenDates: false }, { end: "person", actions: ["discard"] }],
  ["an edit refused for unseen dates after an access change", { ...datesEdit, capture: "changed" }, { end: "person", actions: ["discard"] }],
];
for (const [name, facts, way] of expected) assert.deepEqual(taskDeliveryWay(facts), way, name);

// A writer cannot store an open state the list lacks: nothing ends it.
assert.throws(() => recordedTaskState("not-written", "destination-disconnected", false), /No task delivery action ends not-written destination-disconnected certain/);
assert.throws(() => recordedTaskState("blocked", "task-create-unconfirmed", [false, true]), /No task delivery action ends blocked/);
assert.deepEqual(recordedTaskState("blocked", "destination-disconnected", [false, true]), { status: "blocked", errorCode: "destination-disconnected" });
assert.deepEqual(recordedTaskState("not-needed", "copy-removed", true), { status: "not-needed", errorCode: "copy-removed" }, "a settled row ends whatever its certainty");
console.log(`ok ${expected.length} reviewed states end as fixed; an unrecorded state is never stored`);
