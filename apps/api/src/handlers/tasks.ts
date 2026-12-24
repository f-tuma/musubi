import { createHash, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { logger } from "@musubi/config";
import {
  BadRequestError, TaskDatesNeedUpdateError, ForbiddenError, NotFoundError, calendarSupportsTaskLinks, TaskCreateSchema, TaskDeleteRequestSchema,
  TASK_FORK_NOT_COMMITTED_CODE, TaskDiscardRequestSchema, TaskLinkRequestSchema, TaskPatchRequestSchema, TaskSchema, TaskUpdateSchema,
  anyZoneDateTurn, CLIENT_VERSION_HEADER, hasRecurrenceDates, isCompatibleVersion, retypeRecurrenceDates, TASK_DATES_TURNED_SINCE, type Task, type TaskContentPatch, type TaskCreate, type TaskUpdate,
} from "@musubi/types";
import {
  createTask, DuplicateTaskMutationError, forkTask, getTaskForkReplay, getCalendarMembers, getExternalLinkForCalendar, getTaskDeliveryStatus,
  getTaskMutationOutboxIDs, getTaskMutationReceipt, getTaskSnapshot, getUserTask, getUserTasks, linkTask, rejectTaskFork, removeTask,
  taskOutboxSnapshot, TaskDiscardError, discardUnconfirmedTaskChange, removeUnlinkedTaskCreate, resendUnconfirmedTaskCreate, unlinkTask, updateTask, type TaskMutation, type TaskSnapshot,
} from "@musubi/db";
import { assertCan } from "../permissions";
import { requireUUID } from "../request_validation";
import { deliverTaskOutbox, discardTaskChangeFromCalendar, prepareTaskWrites } from "../sync/engine";
import { notifyCalendarMembers } from "./stream";

function normalizeCompletion<T extends TaskCreate | TaskUpdate>(task: T): T {
  return task.status === "completed" ? { ...task, completedAt: task.completedAt ?? new Date(), percentComplete: 100 } : task;
}
function toMutation(task: TaskCreate | TaskUpdate): TaskMutation {
  return { calendarID: task.calendarID, title: task.title, description: task.description ?? null,
    status: task.status, start: task.start ?? null, due: task.due ?? null, isAllDay: task.isAllDay,
    completedAt: task.completedAt ?? null, percentComplete: task.percentComplete, priority: task.priority,
    recurrence: task.recurrence ?? null, relatedTo: task.relatedTo ?? null, url: task.url ?? null };
}
export function parseTaskCreateBody(body: unknown) {
  try {
    const task = normalizeCompletion(TaskCreateSchema.parse(body));
    return { ...task, id: requireUUID(task.id, "task.id"), calendarID: requireUUID(task.calendarID, "task.calendarID") };
  } catch (error) {
    if (error instanceof BadRequestError) throw error;
    throw new BadRequestError("Request is missing valid task data...");
  }
}
// Draft parser retained for existing forms. HTTP writes additionally require
// revision; a full DTO can never change memberships or home.
export function parseTaskUpdateBody(body: unknown) {
  try {
    const task = normalizeCompletion(TaskUpdateSchema.parse(body));
    return { ...task, calendarID: requireUUID(task.calendarID, "task.calendarID") };
  } catch (error) {
    if (error instanceof BadRequestError) throw error;
    throw new BadRequestError("Request is missing valid task data...");
  }
}
export function parseTaskPatchBody(body: unknown) {
  const parsed = TaskPatchRequestSchema.safeParse(body);
  if (!parsed.success) throw new BadRequestError("A task patch and its current expectedRevision are required.");
  return parsed.data;
}
export function normalizeTaskPatch(existing: Task, patch: TaskContentPatch): TaskContentPatch {
  if (patch.status === "completed" || existing.status === "completed" && patch.status === undefined)
    return { ...patch, completedAt: patch.completedAt ?? existing.completedAt ?? new Date(), percentComplete: 100 };
  if (patch.status !== undefined && existing.status === "completed")
    return { ...patch, completedAt: null, percentComplete: patch.percentComplete === undefined || patch.percentComplete === 100 ? 0 : patch.percentComplete };
  return patch;
}
/** A switch between all-day and timed that leaves the task's extra dates as
 * they were. A client from TASK_DATES_TURNED_SINCE on turned them in the
 * person's zone, and the same text means that zone left them as they were
 * (it refuses a switch it cannot turn). An older client turned only the due:
 * Musubi turns each date only when every zone the old and new due allow gives
 * the same day or time, and otherwise refuses rather than store a guessed day.
 * A date with a duration (PERIOD) or a zone kept as the calendar wrote it has
 * no turn for any client. */
export function withTaskDatesTurned(existing: Task, patch: TaskContentPatch, clientVersion: string | undefined): TaskContentPatch {
  const allDay = patch.isAllDay ?? existing.isAllDay;
  if (allDay === existing.isAllDay || patch.recurrence !== undefined && (patch.recurrence ?? null) !== (existing.recurrence ?? null) || !hasRecurrenceDates(existing.recurrence)) return patch;
  if (retypeRecurrenceDates(existing.recurrence!, value => value) === null)
    throw new BadRequestError("This task's extra dates cannot become all-day or timed: one has a duration or its own time zone. No changes were saved.");
  if (isCompatibleVersion(clientVersion, TASK_DATES_TURNED_SINCE)) return patch;
  const before = existing.start ?? existing.due, after = (patch.start === undefined ? existing.start : patch.start) ?? (patch.due === undefined ? existing.due : patch.due);
  const turned = before && after ? retypeRecurrenceDates(existing.recurrence!, anyZoneDateTurn(before, existing.isAllDay, after, allDay)) : null;
  if (turned === null) throw new TaskDatesNeedUpdateError("Musubi could not move this task's extra dates. Update Musubi to change this task. No changes were saved.");
  return { ...patch, recurrence: turned };
}
function taskIdentity(req: Request, fallback: string = randomUUID()) {
  const supplied = req.get("Idempotency-Key");
  return { actorID: req.user!.id, mutationID: supplied === undefined ? fallback : requireUUID(supplied, "Idempotency-Key") };
}
type VisibleTask = NonNullable<Awaited<ReturnType<typeof getUserTask>>>;
export function taskResponse(task: VisibleTask): Task {
  return TaskSchema.parse({ ...task, calendarID: task.originCalendarID ?? task.calendarID ?? task.calendars[0], calendarIDs: task.calendars,
    capabilities: { edit: task.canEdit, delete: task.canDelete, link: task.canShareContent, fork: task.canShareContent,
      unlinkCalendarIDs: task.editableCalendarIDs.filter((id) => id !== task.originCalendarID) } });
}
async function visibleSnapshot(req: Request, taskID: string) {
  const visible = await getUserTask(req.user!.id, taskID);
  if (!visible) throw new NotFoundError("Task not found.");
  const snapshot = await getTaskSnapshot(taskID);
  if (!snapshot || snapshot.deletedAt) throw new NotFoundError("Task not found.");
  return { visible, snapshot };
}
async function assertTaskCapableCalendar(calendarID: string) {
  const link = await getExternalLinkForCalendar(calendarID);
  if (link && (!link.supportsTasks || link.disabled)) throw new BadRequestError("This calendar does not support task writes.");
}
/** Nothing was saved because the task is no longer what the request expected.
 * `current` is the task as this person may see it now, null when they may not. */
async function changed(req: Request, res: Response, taskID: string) {
  const current = await getUserTask(req.user!.id, taskID);
  return res.status(409).json({ error: "The task or its source access changed. Refresh before saving; your changes have not been saved.", code: "task-source-changed", localCommitted: false,
    current: current ? taskResponse(current) : null });
}
/** No text or private memberships in the frame. Current authorized reads
 * determine what a recipient may see, including after unlink/deletion. */
async function notifyTask(actorID: string, task: TaskSnapshot, type: "task_created" | "task_updated" | "task_removed", previous: string[] = []) {
  const members = await Promise.all([...new Set([...previous, ...task.calendars])].map(getCalendarMembers));
  const audience = [...new Set([actorID, ...members.flatMap(rows => rows.map(member => member.userID))])];
  const payload = { id: task.id, revision: task.revision, actorID };
  switch (type) {
    case "task_created": notifyCalendarMembers(audience, "task_created", payload); break;
    case "task_updated": notifyCalendarMembers(audience, "task_updated", payload); break;
    case "task_removed": notifyCalendarMembers(audience, "task_removed", payload); break;
  }
}
function afterTaskCommit(identity: ReturnType<typeof taskIdentity>, task: TaskSnapshot,
  type: "task_created" | "task_updated" | "task_removed", previous: string[] = []) {
  // Wakeup failure cannot turn a saved local task into an apparent failed save.
  void notifyTask(identity.actorID, task, type, previous).catch(() => logger.warn("tasks.notification.failed", { taskID: task.id }));
  void getTaskMutationOutboxIDs(identity.actorID, identity.mutationID).then(ids => Promise.all(ids.map(({ id }) => deliverTaskOutbox(id))))
    .catch(() => logger.warn("tasks.delivery.wakeup_failed", { taskID: task.id }));
}
async function mutationResponse(req: Request, task: Pick<TaskSnapshot, "id">) {
  const visible = await getUserTask(req.user!.id, task.id).catch(() => null);
  // Permissions may change after commit: never return an unfiltered snapshot.
  const response = { task: visible ? taskResponse(visible) : null, localCommitted: true as const };
  try { return { ...response, delivery: await getTaskDeliveryStatus(req.user!.id, task.id) }; }
  catch { return response; }
}
type TaskWriteIdentity = ReturnType<typeof taskIdentity> & { fingerprint?: string };
type TaskWrite = {
  operation: "create" | "update" | "delete"; taskID: string;
  /** The validated body as it was sent, before the server fills in anything. */
  request: unknown;
};
/** Answers a repeat from what its first request saved. Only that person's own
 * receipt is read, and the task is shown as they may see it now. False when
 * nothing was saved under this identity yet. */
async function sendTaskReplay(req: Request, res: Response, { actorID, mutationID, fingerprint }: TaskWriteIdentity, { operation }: TaskWrite) {
  const saved = await getTaskMutationReceipt(actorID, mutationID);
  if (!saved) return false;
  // Another change under this key, or one saved before repeats were answered.
  if (saved.fingerprint !== fingerprint) throw new DuplicateTaskMutationError();
  const { taskID: id, revision } = saved;
  const response = await mutationResponse(req, { id });
  if (operation === "delete") res.json({ ...response, id, revision, removed: saved.operation === "delete" });
  else res.status(operation === "create" ? 201 : 200).json(response);
  return true;
}
/** Runs one task write at most once per identity the client gave it. The receipt
 * is looked up first, because a repeat no longer matches the revision it expects,
 * and again when the write saved nothing: the same request may have committed
 * meanwhile. `write` returns null when the task is not what the request expected. */
async function runTaskWrite(req: Request, res: Response, target: TaskWrite,
  write: (identity: TaskWriteIdentity) => Promise<TaskSnapshot | null>, answer: (task: TaskSnapshot) => Promise<unknown>) {
  const { operation, taskID, request } = target;
  // A client names a change by its key, or a new task by its own ID.
  const named = operation === "create" || req.get("Idempotency-Key") !== undefined;
  const identity: TaskWriteIdentity = { ...taskIdentity(req, operation === "create" ? taskID : undefined), ...(named ? {
    fingerprint: createHash("sha256").update(JSON.stringify({ operation, taskID: taskID.toLowerCase(), request })).digest("hex"),
  } : {}) };
  if (named && await sendTaskReplay(req, res, identity, target)) return;
  let task: TaskSnapshot | null;
  try { task = await write(identity); }
  catch (error) {
    if (named && await sendTaskReplay(req, res, identity, target)) return;
    throw error;
  }
  if (task) return void await answer(task);
  if (named && await sendTaskReplay(req, res, identity, target)) return;
  await changed(req, res, taskID);
}
export async function handlerGetTasks(req: Request, res: Response) {
  res.json({ tasks: (await getUserTasks(req.user!.id)).map(taskResponse) });
}
export async function handlerGetTask(req: Request, res: Response) {
  const task = await getUserTask(req.user!.id, requireUUID(req.params.taskId, "taskId"));
  if (!task) throw new NotFoundError("Task not found.");
  res.json(taskResponse(task));
}
export async function handlerCreateTask(req: Request, res: Response) {
  const input = parseTaskCreateBody(req.body);
  await runTaskWrite(req, res, { operation: "create", taskID: input.id, request: TaskCreateSchema.parse(req.body) }, async identity => {
    await assertCan(identity.actorID, input.calendarID, "editTasks");
    await assertTaskCapableCalendar(input.calendarID);
    const preparedDestinations = await prepareTaskWrites(TaskSchema.parse({ ...input, creatorID: identity.actorID,
      originCalendarID: input.calendarID, calendarIDs: [input.calendarID], revision: 1 }), [{ calendarID: input.calendarID, action: "create" }], { refuseRecurrence: true });
    const task = await createTask({ ...toMutation(input), id: input.id, creatorID: identity.actorID }, { ...identity, preparedDestinations });
    afterTaskCommit(identity, task, "task_created");
    return task;
  }, async task => res.status(201).json(await mutationResponse(req, task)));
}
/** A PUT carries the whole draft, a PATCH only what changed; both end as a patch. */
function parseTaskUpdate(req: Request) {
  if (req.method !== "PUT") {
    const request = parseTaskPatchBody(req.body);
    return { homeID: undefined, sent: request, ...request };
  }
  const input = parseTaskUpdateBody(req.body);
  const { calendarID: homeID, ...content } = toMutation(input);
  return { homeID, sent: TaskUpdateSchema.parse(req.body), ...parseTaskPatchBody({ patch: content, expectedRevision: input.expectedRevision,
    expectedProviderReadRetiredGeneration: input.expectedProviderReadRetiredGeneration }) };
}
export async function handlerUpdateTask(req: Request, res: Response) {
  const taskID = requireUUID(req.params.taskId, "taskId");
  const { homeID, sent, ...request } = parseTaskUpdate(req);
  await runTaskWrite(req, res, { operation: "update", taskID, request: sent }, async identity => {
    const { visible, snapshot } = await visibleSnapshot(req, taskID);
    if (!visible.canEdit) throw new ForbiddenError("Only the task home permits changing shared content.");
    if (homeID !== undefined && homeID !== snapshot.originCalendarID) throw new BadRequestError("Use task link or fork to change calendar membership.");
    if (snapshot.revision !== request.expectedRevision) return null;
    const existing = taskOutboxSnapshot(snapshot, snapshot.calendars), patch = withTaskDatesTurned(existing, normalizeTaskPatch(existing, request.patch), req.get(CLIENT_VERSION_HEADER));
    const next = taskOutboxSnapshot({ ...snapshot, ...patch, revision: snapshot.revision + 1, sequence: snapshot.sequence + 1 }, snapshot.calendars);
    // An edit that changes the repetition is refused when the home calendar
    // cannot store it; one that leaves it alone never is, and a discard puts
    // back what the home calendar holds.
    const refuseRecurrence = (["recurrence", "isAllDay"] as const).some(key => patch[key] !== undefined && (patch[key] ?? null) !== (snapshot[key] ?? null));
    const preparedDestinations = await prepareTaskWrites(next, snapshot.calendars.map(calendarID => ({ calendarID, action: "update" })),
      { refuseRecurrence, from: taskOutboxSnapshot(snapshot, snapshot.calendars) });
    const task = await updateTask(taskID, patch, { ...identity, expectedRevision: request.expectedRevision,
      expectedProviderReadRetiredGeneration: request.expectedProviderReadRetiredGeneration, preparedDestinations });
    if (task) afterTaskCommit(identity, task, "task_updated");
    return task;
  }, async task => res.json(await mutationResponse(req, task)));
}
/** The delivery `operationID` of the task as this person's status shows it,
 * with the actions its way out offers (`taskDeliveryWay`). Each action below
 * runs only when offered here, and its writer checks the offer again on the
 * row it locks. */
async function deliveryTarget(req: Request, taskID: string, operationID: string) {
  return (await getTaskDeliveryStatus(req.user!.id, taskID)).targets.find(item => item.operationId === operationID);
}
/** Only those who edit the task at its home act on its delivery, or the
 * owner of the connection the delivery is written through: after a
 * disconnect only they still see it. */
async function assertDeliveryAction(req: Request, snapshot: TaskSnapshot, taskID: string, owned: boolean) {
  if (owned) return;
  if (!snapshot.deletedAt) {
    if (!(await visibleSnapshot(req, taskID)).visible.canEdit) throw new ForbiddenError("Only the task home permits changing shared content.");
    return;
  }
  const home = snapshot.originCalendarID ?? snapshot.calendarID;
  if (!home) throw new NotFoundError("Task not found.");
  await assertCan(req.user!.id, home, "editTasks");
}
/** Discards a stopped change. `discard`: Musubi takes back the version the
 * home calendar holds, so the task's other changes can be delivered. `drop`:
 * the change stops without a request to the calendar, and the next read of
 * the calendar decides what the task shows. */
export async function handlerDiscardTaskRecurrence(req: Request, res: Response) {
  // The revision the delivery state was shown for: a discard drops only the
  // changes the user saw, so it and a concurrent edit end in one order.
  const body = TaskDiscardRequestSchema.safeParse(req.body);
  if (!body.success) throw new BadRequestError("Discard needs the current expectedRevision and no changes.");
  const taskID = requireUUID(req.params.taskId, "taskId"), operationID = requireUUID(req.params.operationId, "operationId");
  // A deleted task whose delete waits behind a conflict can be brought back.
  const snapshot = await getTaskSnapshot(taskID);
  if (!snapshot) throw new NotFoundError("Task not found.");
  const target = await deliveryTarget(req, taskID, operationID);
  const unavailable = () => res.status(409).json({ error: "This change can no longer be discarded. Refresh its status.", code: "task-recurrence-discard-unavailable", localCommitted: false });
  if (!target || !target.actions.includes("discard") && !target.actions.includes("drop")) return unavailable();
  await assertDeliveryAction(req, snapshot, taskID, target.owned);
  if (snapshot.revision !== body.data.expectedRevision) return changed(req, res, taskID);
  if (target.actions.includes("drop")) {
    try { await discardUnconfirmedTaskChange(taskID, operationID, snapshot.revision); }
    catch (error) { if (error instanceof TaskDiscardError) return changed(req, res, taskID); throw error; }
    return res.json(await mutationResponse(req, { ...snapshot, id: taskID }));
  }
  let queued: string[];
  try { queued = await discardTaskChangeFromCalendar(taskOutboxSnapshot(snapshot, snapshot.calendars), operationID, target.calendarId); }
  catch (error) {
    if (!(error instanceof TaskDiscardError)) throw error;
    if (error.code === "no-calendar-version") return unavailable();
    if (error.code === "unavailable") return res.status(503).json({ error: "The calendar could not be reached. Nothing was changed; try again.", code: "task-calendar-unavailable", localCommitted: false });
    return changed(req, res, taskID);
  }
  const task = { ...snapshot, id: taskID };
  void notifyTask(req.user!.id, task, "task_updated").catch(() => logger.warn("tasks.notification.failed", { taskID }));
  void Promise.all(queued.map(id => deliverTaskOutbox(id))).catch(() => logger.warn("tasks.delivery.wakeup_failed", { taskID }));
  res.json(await mutationResponse(req, task));
}
/** Sends again a CREATE that may already have put the task in its calendar
 * but that Musubi cannot confirm there; the person was warned that the task
 * may then be there twice. */
export async function handlerResendTaskCreate(req: Request, res: Response) {
  const body = TaskDiscardRequestSchema.safeParse(req.body);
  if (!body.success) throw new BadRequestError("Sending again needs the current expectedRevision and no changes.");
  const taskID = requireUUID(req.params.taskId, "taskId"), operationID = requireUUID(req.params.operationId, "operationId");
  if (!(await visibleSnapshot(req, taskID)).visible.canEdit) throw new ForbiddenError("Only the task home permits changing shared content.");
  const target = await deliveryTarget(req, taskID, operationID);
  if (!target?.actions.includes("resend")) return res.status(409).json({ error: "This task can no longer be sent again. Refresh its status.", code: "task-create-resend-unavailable", localCommitted: false });
  let queued: string;
  try { queued = await resendUnconfirmedTaskCreate(taskID, operationID, body.data.expectedRevision, req.user!.id); }
  catch (error) { if (error instanceof TaskDiscardError) return changed(req, res, taskID); throw error; }
  void deliverTaskOutbox(queued).catch(() => logger.warn("tasks.delivery.wakeup_failed", { taskID }));
  res.json(await mutationResponse(req, { id: taskID }));
}
/** Removes a CREATE that may already have put the task in its calendar. With
 * the task still there in Musubi, this deletes the task at its home or
 * unlinks a linked calendar; either way the delete ends the CREATE and goes
 * to the address its answer gave, if any (`endCreatesAwaitingChoiceInTransaction`).
 * A task already gone from that calendar in Musubi only ends the CREATE. */
export async function handlerRemoveTaskCreate(req: Request, res: Response) {
  const body = TaskDiscardRequestSchema.safeParse(req.body);
  if (!body.success) throw new BadRequestError("Remove needs the current expectedRevision and no changes.");
  const taskID = requireUUID(req.params.taskId, "taskId"), operationID = requireUUID(req.params.operationId, "operationId");
  const snapshot = await getTaskSnapshot(taskID);
  if (!snapshot) throw new NotFoundError("Task not found.");
  const target = await deliveryTarget(req, taskID, operationID);
  if (!target?.actions.includes("remove")) return res.status(409).json({ error: "This task can no longer be removed here. Refresh its status.", code: "task-create-remove-unavailable", localCommitted: false });
  if (snapshot.revision !== body.data.expectedRevision) return changed(req, res, taskID);
  const identity = { actorID: req.user!.id, mutationID: randomUUID() };
  if (snapshot.deletedAt || !snapshot.calendars.includes(target.calendarId)) {
    await assertDeliveryAction(req, snapshot, taskID, target.owned);
    let queued: string[];
    try { queued = await removeUnlinkedTaskCreate(taskID, operationID, snapshot.revision, identity.actorID); }
    catch (error) { if (error instanceof TaskDiscardError) return changed(req, res, taskID); throw error; }
    void Promise.all(queued.map(id => deliverTaskOutbox(id))).catch(() => logger.warn("tasks.delivery.wakeup_failed", { taskID }));
    return res.json(await mutationResponse(req, { id: taskID }));
  }
  const home = target.calendarId === (snapshot.originCalendarID ?? snapshot.calendarID);
  // Deleting at the home needs only its role (`canDelete`), not its content:
  // a home that cannot be read hides the task, yet its CREATE is removed.
  await assertCan(identity.actorID, target.calendarId, "editTasks");
  const preparedDestinations = await prepareTaskWrites(taskOutboxSnapshot(snapshot, snapshot.calendars),
    (home ? snapshot.calendars : [target.calendarId]).map(calendarID => ({ calendarID, action: "delete" as const })));
  const options = { ...identity, expectedRevision: snapshot.revision, expectedProviderReadRetiredGeneration: snapshot.providerReadRetiredGeneration ?? 0, preparedDestinations };
  const task = home ? await removeTask(taskID, options) : await unlinkTask(taskID, target.calendarId, options);
  if (!task) return changed(req, res, taskID);
  afterTaskCommit(identity, task, task.deletedAt ? "task_removed" : "task_updated", snapshot.calendars);
  res.json(await mutationResponse(req, task));
}
async function shareTask(req: Request, res: Response, fork: boolean) {
  const parsed = TaskLinkRequestSchema.safeParse(req.body);
  if (!parsed.success) throw new BadRequestError("A destination and current expectedRevision are required.");
  const input = parsed.data, taskID = requireUUID(req.params.taskId, "taskId"), identity = taskIdentity(req);
  const reconcileFork = async () => {
    if (!fork) return false;
    const previous = await getTaskForkReplay(taskID, input.calendarID, { ...identity,
      expectedRevision: input.expectedRevision,
      expectedProviderReadRetiredGeneration: input.expectedProviderReadRetiredGeneration });
    if (!previous) return false;
    if (previous.kind === "not-committed") {
      res.status(409).json({ error: "The task or its source access changed. Refresh before copying; no copy was saved.",
        code: TASK_FORK_NOT_COMMITTED_CODE, localCommitted: false });
      return true;
    }
    // The saved identity is not a read grant. The response uses only current
    // copy permissions, even if the source changed or access was revoked.
    res.status(201).json(await mutationResponse(req, { id: previous.taskID }));
    return true;
  };
  const rejectFork = async () => {
    try {
      await rejectTaskFork(taskID, input.calendarID, { ...identity, expectedRevision: input.expectedRevision,
        expectedProviderReadRetiredGeneration: input.expectedProviderReadRetiredGeneration });
    } catch (error) {
      if (!(error instanceof DuplicateTaskMutationError)) throw error;
    }
    return reconcileFork();
  };
  if (await reconcileFork()) return;
  const { visible, snapshot } = await visibleSnapshot(req, taskID);
  if (!visible.canShareContent) throw new ForbiddenError("Refresh the task home before sharing its content.");
  if (snapshot.revision !== input.expectedRevision) {
    if (fork && await rejectFork()) return;
    return changed(req, res, taskID);
  }
  await assertCan(identity.actorID, input.calendarID, "editTasks");
  await assertTaskCapableCalendar(input.calendarID);
  if (!fork) {
    const destination = await getExternalLinkForCalendar(input.calendarID);
    if (!calendarSupportsTaskLinks({ provider: destination?.provider, supportsTasks: destination?.supportsTasks }))
      throw new ForbiddenError("This calendar cannot maintain a live task link. Make an independent copy instead. No changes were saved.");
  }
  const id = fork ? randomUUID() : taskID;
  const projection = fork ? TaskSchema.parse({ ...taskOutboxSnapshot(snapshot, [input.calendarID]), id, creatorID: identity.actorID,
    calendarID: input.calendarID, originCalendarID: input.calendarID, calendarIDs: [input.calendarID], revision: 1,
    sequence: 0, providerReadRetiredGeneration: undefined })
    : taskOutboxSnapshot(snapshot, [...new Set([...snapshot.calendars, input.calendarID])]);
  const preparedDestinations = await prepareTaskWrites(projection,
    !fork && snapshot.calendars.includes(input.calendarID) ? [] : [{ calendarID: input.calendarID, action: "create" }]);
  const options = { ...identity, expectedRevision: input.expectedRevision,
    expectedProviderReadRetiredGeneration: input.expectedProviderReadRetiredGeneration, preparedDestinations };
  let task;
  try {
    task = fork ? await forkTask(taskID, { id, calendarID: input.calendarID }, options) : await linkTask(taskID, input.calendarID, options);
  } catch (error) {
    // Transactions serialize the mutation key. If another request committed
    // while preflight was running, recover its result without another write.
    if (error instanceof DuplicateTaskMutationError && await reconcileFork()) return;
    throw error;
  }
  if (!task) {
    if (fork && await rejectFork()) return;
    return changed(req, res, taskID);
  }
  afterTaskCommit(identity, task, fork ? "task_created" : "task_updated", fork ? [] : snapshot.calendars);
  res.status(fork ? 201 : 200).json(await mutationResponse(req, task));
}
export async function handlerLinkTask(req: Request, res: Response) { return shareTask(req, res, false); }
export async function handlerForkTask(req: Request, res: Response) { return shareTask(req, res, true); }
export async function handlerRemoveTask(req: Request, res: Response) {
  const parsed = TaskDeleteRequestSchema.safeParse(req.body);
  if (!parsed.success) throw new BadRequestError("The current expectedRevision is required.");
  const input = parsed.data, taskID = requireUUID(req.params.taskId, "taskId");
  await runTaskWrite(req, res, { operation: "delete", taskID, request: input }, async identity => {
    const { visible, snapshot } = await visibleSnapshot(req, taskID);
    if (snapshot.revision !== input.expectedRevision) return null;
    if (input.unlinkCalendarID) await assertCan(identity.actorID, input.unlinkCalendarID, "editTasks");
    else if (!visible.canDelete) throw new ForbiddenError("Only the task home permits deleting the shared task.");
    const actions = (input.unlinkCalendarID ? [input.unlinkCalendarID] : snapshot.calendars).map(calendarID => ({ calendarID, action: "delete" as const }));
    const preparedDestinations = await prepareTaskWrites(taskOutboxSnapshot(snapshot, snapshot.calendars), actions);
    const options = { ...identity, expectedRevision: input.expectedRevision,
      expectedProviderReadRetiredGeneration: input.expectedProviderReadRetiredGeneration, preparedDestinations };
    const task = input.unlinkCalendarID ? await unlinkTask(taskID, input.unlinkCalendarID, options) : await removeTask(taskID, options);
    if (task) afterTaskCommit(identity, task, task.deletedAt ? "task_removed" : "task_updated", snapshot.calendars);
    return task;
  }, async task => res.json({ ...await mutationResponse(req, task), id: task.id, revision: task.revision, removed: Boolean(task.deletedAt) }));
}
