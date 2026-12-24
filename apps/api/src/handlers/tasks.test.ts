import assert from "node:assert/strict";
import { can, TaskSchema, TaskStatusSchema } from "@musubi/types";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "dev";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

async function main() {
  const { parseTaskCreateBody, parseTaskUpdateBody, parseTaskPatchBody, normalizeTaskPatch, withTaskDatesTurned } = await import("./tasks");
  const { retypeRecurrenceDates, TASK_DATES_TURNED_SINCE, zoneDateTurn } = await import("@musubi/types");

  const created = parseTaskCreateBody({
    id: "00000000-0000-4000-8000-000000000001",
    calendarID: "00000000-0000-4000-8000-000000000002",
    title: "Complete VTODO support",
    status: "completed",
    percentComplete: 20,
  });
  assert.equal(created.percentComplete, 100);
  assert.ok(created.completedAt instanceof Date);

  // Saving another task must not depend on a completion-only representation:
  // all native statuses and recurrence survive the same JSON request/response
  // boundaries used by create, update, and a subsequent list refresh.
  for (const status of TaskStatusSchema.options) {
    const input = {
      id: "00000000-0000-4000-8000-000000000003",
      calendarID: created.calendarID,
      title: `Persist ${status}`,
      status,
      percentComplete: status === "in-process" ? 40 : 0,
      isAllDay: true,
      due: "2026-09-12T00:00:00.000Z",
      recurrence: "RRULE:FREQ=WEEKLY;BYDAY=SA",
    };
    const parsed = parseTaskCreateBody(JSON.parse(JSON.stringify(input)));
    const saved = TaskSchema.parse(JSON.parse(JSON.stringify({ ...parsed, creatorID: "owner" })));
    const update = parseTaskUpdateBody(JSON.parse(JSON.stringify(saved)));
    assert.equal(saved.status, status);
    assert.equal(update.status, status);
    assert.equal(saved.percentComplete, status === "completed" ? 100 : input.percentComplete);
    assert.equal(update.recurrence, input.recurrence);
    assert.equal(update.isAllDay, true);
    assert.equal(update.due?.toISOString(), input.due);
  }

  const updated = parseTaskUpdateBody({
    calendarID: "00000000-0000-4000-8000-000000000002",
    title: "Reopened task",
  });
  const protectedUpdate = parseTaskUpdateBody({ ...updated, providerReadRetiredGeneration: 42, expectedProviderReadRetiredGeneration: 7 });
  assert.equal("providerReadRetiredGeneration" in protectedUpdate, false);
  assert.equal(protectedUpdate.expectedProviderReadRetiredGeneration, 7);
  assert.equal("providerReadRetiredGeneration" in parseTaskCreateBody({ ...created, providerReadRetiredGeneration: 42 }), false);
  assert.throws(() => parseTaskUpdateBody({ ...updated, expectedProviderReadRetiredGeneration: -1 }));
  assert.equal(updated.status, "needs-action");
  assert.equal(updated.percentComplete, 0);

  assert.throws(
    () =>
      parseTaskCreateBody({
        id: "not-a-uuid",
        calendarID: "00000000-0000-4000-8000-000000000002",
        title: "Invalid",
      }),
    /task\.id/,
  );
  assert.equal(can("editor", "editTasks"), true);
  assert.equal(can("viewer", "editTasks"), false);

  const partial = parseTaskPatchBody({ expectedRevision: 2, patch: { title: "Only title" } });
  assert.deepEqual(partial.patch, { title: "Only title" });
  assert.throws(() => parseTaskPatchBody({ patch: { title: "Missing CAS" } }));
  assert.throws(() => parseTaskPatchBody({ expectedRevision: 1, patch: { calendarIDs: [created.calendarID] } }));
  assert.throws(() => parseTaskPatchBody({ expectedRevision: 1, patch: { creatorID: "another" } }));
  const completed = TaskSchema.parse({ ...created, creatorID: "owner" });
  assert.deepEqual(normalizeTaskPatch(completed, { status: "needs-action" }), { status: "needs-action", completedAt: null, percentComplete: 0 });
  assert.equal(normalizeTaskPatch(completed, { title: "Keep completion" }).percentComplete, 100);
  assert.equal(normalizeTaskPatch({ ...completed, status: "needs-action", completedAt: null }, { status: "completed" }).percentComplete, 100);

  // An older client switches only the due: the dates turn when every zone
  // the due allows agrees, and the edit is refused when they do not.
  const old = "0.2.25", current = TASK_DATES_TURNED_SINCE;
  const timed = TaskSchema.parse({ ...completed, isAllDay: false, start: null, due: new Date("2026-10-19T16:00:00Z"), recurrence: "RDATE:20261025T160000Z" });
  const toDay = { isAllDay: true, due: new Date("2026-10-19T00:00:00Z") };
  assert.deepEqual(withTaskDatesTurned(timed, toDay, old), { ...toDay, recurrence: "RDATE:20261025T000000Z" });
  assert.deepEqual(withTaskDatesTurned(timed, { ...toDay, recurrence: timed.recurrence }, old), { ...toDay, recurrence: "RDATE:20261025T000000Z" }, "an older web client sends the dates unchanged");
  assert.throws(() => withTaskDatesTurned({ ...timed, recurrence: "RDATE:20261026T233000Z" }, toDay, old), /^Error: Musubi could not move this task's extra dates\. Update Musubi to change this task\. No changes were saved\.$/);
  // The phone recognises the refusal by its code, as it does other task errors.
  const { middlewareErrorHandler } = await import("../middleware/error_handler");
  const refusal = (() => { try { withTaskDatesTurned({ ...timed, recurrence: "RDATE:20261026T233000Z" }, toDay, old); } catch (error) { return error; } })();
  const answer = { status: 0, body: {} as Record<string, unknown> };
  const res = { headersSent: false, setHeader() {}, status(code: number) { answer.status = code; return res; }, json(body: Record<string, unknown>) { answer.body = body; return res; } };
  middlewareErrorHandler(refusal as Error, { method: "PATCH", requestId: "r" } as never, res as never, () => {});
  assert.deepEqual([answer.status, answer.body.code, answer.body.localCommitted], [400, "task-dates-need-update", false]);
  // A date no client can turn is refused with its own reason.
  for (const version of [old, current])
    assert.throws(() => withTaskDatesTurned({ ...timed, recurrence: "RDATE;VALUE=PERIOD:20261025T160000Z/PT1H" }, toDay, version), /one has a duration or its own time zone\. No changes were saved\./);
  // A client that turned the dates, or a task without dates, passes as sent.
  const turned = { ...toDay, recurrence: "RDATE:20261027T000000Z" };
  assert.equal(withTaskDatesTurned({ ...timed, recurrence: "RDATE:20261026T233000Z" }, turned, old), turned);
  assert.equal(withTaskDatesTurned({ ...timed, recurrence: null }, toDay, old), toDay);
  assert.equal(withTaskDatesTurned(timed, { title: "No switch" }, old).recurrence, undefined);
  // Where local midnight is UTC midnight, a current client's turn leaves the
  // text as it was: it is stored as sent. An older client is still refused.
  const allDay = TaskSchema.parse({ ...timed, isAllDay: true, due: new Date("2026-10-19T00:00:00Z"), recurrence: "RDATE:20261116T000000Z" });
  for (const zone of ["Europe/London", "Europe/Lisbon", "UTC"]) {
    const draft = { isAllDay: false, due: zoneDateTurn(zone, false)(allDay.due!)!, recurrence: retypeRecurrenceDates(allDay.recurrence!, zoneDateTurn(zone, false)) };
    assert.equal(draft.recurrence, allDay.recurrence, `${zone}: the turn keeps the text`);
    assert.equal(withTaskDatesTurned(allDay, draft, current), draft, `${zone}: all-day to timed`);
    assert.throws(() => withTaskDatesTurned(allDay, draft, old), /Update Musubi to change this task/, `${zone}: an older client`);
    const back = TaskSchema.parse({ ...timed, due: draft.due, recurrence: draft.recurrence });
    const toAllDay = { isAllDay: true, due: zoneDateTurn(zone, true)(back.due!)!, recurrence: retypeRecurrenceDates(back.recurrence!, zoneDateTurn(zone, true)) };
    assert.equal(withTaskDatesTurned(back, toAllDay, current), toAllDay, `${zone}: timed to all-day`);
  }

  console.log("task handler contract ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
