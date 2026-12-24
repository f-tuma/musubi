import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { eq, inArray } from "drizzle-orm";
import { Pool } from "pg";
import { dropOwnedTestDatabase } from "./owned_database_fixture_cleanup";
import { TaskSchema, TaskDeliveryTargetSchema, type TaskDeliveryActionKind } from "@musubi/types";

// Every delivery row a person must end, from the full product of its facts
// (task-delivery-ways-out.test.ts), offers actions that each succeed through
// the server: the row then ends, or is queued to end by itself. The status
// shows exactly the actions the function answers. The product is taken over
// the function in memory; the database runs one row of each class: the same
// offered actions, the action taken, and every stored value a server path
// reads. Codes differ in a path only where a writer names them (the
// recurrence refusal, the provider conflict and the disconnect); every other
// code takes the way the function gives it. This proves each offered action
// works; that the right actions are offered is fixed state by state in
// task-delivery-ways-out.test.ts.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Task delivery actions require an explicit disposable database");
  const adminUrl = process.env.DATABASE_URL; assert(adminUrl);
  const databaseName = `task_delivery_actions_${randomUUID().replace(/-/g, "")}`;
  const databaseUrl = new URL(adminUrl); databaseUrl.pathname = `/${databaseName}`;
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  process.env.DATABASE_URL = databaseUrl.href;
  const pools = new Set<Pool>(), originalConnect = Pool.prototype.connect;
  const connect = mock.method(Pool.prototype, "connect", function (this: Pool, ...args: any[]): any {
    if (this !== admin) pools.add(this);
    return Reflect.apply(originalConnect, this, args);
  });
  try {
    const { db, user, calendars, calendarMembers, calendarTasks, tasks, externalCalendars, externalTasks, taskOutbox, getTaskOutbox, getTaskDeliveryStatus,
      TASK_OUTBOX_ERROR_CODES, TASK_DELIVERY_CAPTURES, taskDeliveryWay, taskDeliveryFactsInTransaction } = await import("@musubi/db");
    const { migrateDatabase } = await import("../../../../packages/db/src/migrate");
    const { getAdapter } = await import("./engine");
    const { initializeSyncWorkCoordinator, stopSyncWorkCoordinator } = await import("./work_coordinator");
    const { handlerDiscardTaskRecurrence, handlerRemoveTaskCreate, handlerResendTaskCreate } = await import("../handlers/tasks");
    const { handlerRetryTaskDelivery } = await import("../handlers/task_delivery");
    await migrateDatabase();
    // Wakeups go to the coordinator port and are only recorded: no delivery
    // runs in the background and changes a row this test reads.
    initializeSyncWorkCoordinator({ families: [], async execute() { return { kind: "skipped", reason: "retired" }; } });
    // The calendars at their adapters' ports: a write check passes, a read
    // returns the calendar's version of the task.
    const providers = { google: getAdapter("google")!, caldav: getAdapter("caldav")! };
    for (const adapter of Object.values(providers)) {
      assert.ok(adapter.assertTaskWrite && adapter.readTask);
      // Both adapters implement these optional port methods (asserted above).
      const port = adapter as Required<Pick<typeof adapter, "assertTaskWrite" | "readTask">>;
      mock.method(port, "assertTaskWrite", async () => undefined);
      mock.method(port, "readTask", async (_u: string, _a: string, _c: string, ref: { externalTaskId: string; icalUid?: string | null }) => ({
        ref: { externalTaskId: ref.externalTaskId, etag: '"calendar"', icalUid: ref.icalUid ?? null },
        task: { externalId: ref.externalTaskId, title: "Calendar version", description: null, status: "needs-action", start: null, due: null, isAllDay: false,
          completedAt: null, percentComplete: 0, priority: 0, recurrence: null, relatedTo: null, sequence: 0, url: null },
      }));
    }
    const owner = `task-delivery-actions:${randomUUID()}`;
    await db.insert(user).values({ id: owner, name: "Task delivery actions", email: `${randomUUID()}@example.invalid` });
    const homeID = randomUUID(), gone = { calendarID: randomUUID(), linkID: randomUUID() };
    // A changed or unavailable capture in each form it takes
    // (`taskDeliveryFactsInTransaction`): another access revision or a task read
    // generation retired since; a source that no longer takes tasks, or a CalDAV
    // source that can no longer be read.
    const CHANGES = ["revision", "no-tasks", "unreadable", "retired"] as const;
    type Change = (typeof CHANGES)[number];
    type Source = typeof externalCalendars.$inferSelect;
    const sources = {} as Record<keyof typeof providers, Source>, altered = {} as Record<keyof typeof providers, Partial<Record<Change, Source>>>;
    for (const id of [homeID]) {
      await db.insert(calendars).values({ id, creatorID: owner, name: "Home", color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID: id, userID: owner, role: "owner" });
    }
    async function connect(provider: keyof typeof providers, values: Partial<typeof externalCalendars.$inferInsert> = {}) {
      const calendarID = randomUUID();
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: provider, color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      const [source] = await db.insert(externalCalendars).values({ calendarID, provider, userID: owner, accountID: owner,
        externalCalendarID: `list:${calendarID}`, supportsEvents: false, supportsTasks: true, ...values }).returning();
      return source!;
    }
    for (const provider of Object.keys(providers) as (keyof typeof providers)[]) {
      sources[provider] = await connect(provider);
      altered[provider] = { "no-tasks": await connect(provider, { supportsTasks: false }),
        ...(provider === "caldav" ? { unreadable: await connect(provider, { providerAccessRole: "caldav:read=no;" }) } : {}) };
    }

    type Facts = Parameters<typeof taskDeliveryWay>[0];
    // A task out of the row's calendar is deleted, or (away from its home)
    // only unlinked from it: both are stored, and Remove takes either path.
    type Case = { facts: Facts; away: "deleted" | "unlinked" | null; change: Change | null; actions: readonly TaskDeliveryActionKind[] };
    const cases: Case[] = [], flags = [false, true] as const;
    for (const action of TaskDeliveryTargetSchema.shape.action.options) for (const status of TaskDeliveryTargetSchema.shape.status.options)
      for (const errorCode of [null, ...TASK_OUTBOX_ERROR_CODES]) for (const uncertain of flags) for (const snapshot of flags) for (const address of flags)
        for (const home of flags) for (const linked of flags) for (const capture of TASK_DELIVERY_CAPTURES) for (const content of flags) for (const unseenDates of flags) for (const addressedByUid of flags) {
          const facts: Facts = { action, status, errorCode, uncertain, snapshot, address, home, linked, capture, content, unseenDates, addressedByUid };
          const way = taskDeliveryWay(facts);
          if (way.end !== "person") continue;
          // A redacted task's read generation is retired since the row only
          // where the home's copy (an address at the home) can read it again.
          const rereads = home && address && action !== "create";
          const changes = capture === "changed" ? content && !rereads ? ["revision"] as const : ["revision", "retired"] as const
            : capture === "unavailable" ? addressedByUid ? ["no-tasks", "unreadable"] as const : ["no-tasks"] as const : [null];
          for (const change of changes) for (const away of linked ? [null] : home ? ["deleted"] as const : ["deleted", "unlinked"] as const) cases.push({ facts, away, change, actions: way.actions });
        }

    type Built = { id: string; taskID: string; calendarID: string; revision: number; nativeID: string; facts: Facts; away: Case["away"]; change: Change | null };
    async function build(selected: { facts: Facts; away: Case["away"]; change: Change | null }[]) {
      const built: Built[] = [], taskRows: (typeof tasks.$inferInsert)[] = [], links: (typeof calendarTasks.$inferInsert)[] = [];
      const mappings: (typeof externalTasks.$inferInsert)[] = [], rows: (typeof taskOutbox.$inferInsert)[] = [];
      for (const { facts, away, change } of selected) {
        const provider = facts.addressedByUid ? "caldav" : "google", adapter = providers[provider];
        const source = (change && altered[provider][change]) ?? sources[provider];
        const disconnected = facts.capture === "disconnected";
        const calendarID = disconnected ? gone.calendarID : source.calendarID!, linkID = disconnected ? gone.linkID : source.id;
        const taskID = randomUUID(), id = randomUUID(), nativeID = `native-${randomUUID()}`, home = facts.home ? calendarID : homeID;
        const deletedAt = away === "deleted" ? new Date("2026-10-26T12:00:00Z") : null;
        // Without its content the task was redacted (generation 1) and its
        // home's copy, if any, cannot read it again (no etag); a home that
        // cannot be read hides it alone. A retired change leaves the row at 0.
        const hiddenByHome = facts.home && facts.capture === "unavailable";
        const generation = change === "retired" || !facts.content && !hiddenByHome ? 1 : 0, rowGeneration = change === "retired" ? 0 : generation;
        const task = { id: taskID, creatorID: owner, calendarID: home, originCalendarID: home, revision: 2, title: "Musubi version", status: "in-process" as const,
          due: new Date("2026-10-26T14:45:00Z"), priority: 2, deletedAt, ...(generation ? { providerReadRetiredGeneration: generation } : {}) };
        taskRows.push(task);
        const calendarIDs = [...new Set([home, ...(facts.linked ? [calendarID] : [])])];
        for (const linked of calendarIDs) if (!(deletedAt && linked !== home) && linked !== gone.calendarID) links.push({ taskID, calendarID: linked });
        const accepted = TaskSchema.parse({ ...task, calendarIDs }), projection = JSON.parse(JSON.stringify(adapter.projectTask!(accepted)));
        const icalUid = provider === "caldav" ? `${taskID}@musubi` : null;
        if (facts.address && facts.action !== "create") mappings.push({ taskID, calendarID, provider, externalCalendarID: source.externalCalendarID,
          externalTaskID: nativeID, etag: facts.content || hiddenByHome ? '"v1"' : null, icalUid, accountID: owner, externalCalendarLinkID: source.id, projectionBaseline: projection });
        rows.push({ id, actorID: owner, mutationID: randomUUID(), position: 0, taskID, revision: task.revision, calendarID, externalCalendarLinkID: linkID,
          provider, userID: owner, accountID: owner, externalCalendarID: source.externalCalendarID,
          externalTaskID: facts.action !== "create" && facts.address ? nativeID : null, expectedEtag: facts.action !== "create" && facts.address ? '"v1"' : null,
          providerAccessRevision: source.providerAccessRevision + (change === "revision" ? 1 : 0), retiredGeneration: rowGeneration, action: facts.action,
          payload: { task: accepted, projectionBaseline: facts.address ? projection : null, ...(facts.unseenDates ? { unseenDates: "RDATE;VALUE=DATE:20261025" } : {}) }, status: facts.status, errorCode: facts.errorCode, uncertain: facts.uncertain,
          remoteSnapshot: facts.snapshot ? projection : null,
          resultRef: facts.action === "create" && facts.address ? { externalTaskId: nativeID, etag: '"v1"', ...(icalUid ? { icalUid } : {}) } : null });
        built.push({ id, taskID, calendarID, revision: task.revision, nativeID, facts, away, change });
      }
      const chunk = 400;
      for (let i = 0; i < taskRows.length; i += chunk) await db.insert(tasks).values(taskRows.slice(i, i + chunk));
      for (let i = 0; i < links.length; i += chunk) await db.insert(calendarTasks).values(links.slice(i, i + chunk));
      for (let i = 0; i < mappings.length; i += chunk) await db.insert(externalTasks).values(mappings.slice(i, i + chunk));
      for (let i = 0; i < rows.length; i += chunk) await db.insert(taskOutbox).values(rows.slice(i, i + chunk));
      return built;
    }
    async function call(handler: (req: never, res: never) => Promise<unknown>, params: Record<string, string>, body?: unknown) {
      const answer = { code: 200, body: undefined as unknown };
      const res = { status(code: number) { answer.code = code; return res; }, json(body: unknown) { answer.body = body; return res; }, setHeader() { return res; } };
      await handler({ user: { id: owner }, params, body, headers: {}, query: {}, get: () => undefined } as never, res as never);
      return answer;
    }
    const handlers: Record<TaskDeliveryActionKind, (row: Built) => ReturnType<typeof call>> = {
      retry: row => call(handlerRetryTaskDelivery as never, { taskId: row.taskID, operationId: row.id }),
      apply: row => call(handlerRetryTaskDelivery as never, { taskId: row.taskID, operationId: row.id }),
      discard: row => call(handlerDiscardTaskRecurrence as never, { taskId: row.taskID, operationId: row.id }, { expectedRevision: row.revision }),
      drop: row => call(handlerDiscardTaskRecurrence as never, { taskId: row.taskID, operationId: row.id }, { expectedRevision: row.revision }),
      remove: row => call(handlerRemoveTaskCreate as never, { taskId: row.taskID, operationId: row.id }, { expectedRevision: row.revision }),
      resend: row => call(handlerResendTaskCreate as never, { taskId: row.taskID, operationId: row.id }, { expectedRevision: row.revision }),
    };

    // One row per class, each class run with its own copy: every action starts from the row as stored.
    // A server path reads only these codes, and the recorded unseen dates only with their code.
    const namedCodes: readonly (string | null)[] = ["task-recurrence-projection-unsupported", "task-provider-conflict", "destination-disconnected", "task-unseen-dates"];
    const classOf = (entry: Case, action: TaskDeliveryActionKind) => JSON.stringify([action, entry.actions, entry.away, entry.change,
      { ...entry.facts, errorCode: entry.facts.errorCode === null || namedCodes.includes(entry.facts.errorCode) ? entry.facts.errorCode : "other",
        unseenDates: entry.facts.errorCode === "task-unseen-dates" && entry.facts.unseenDates }]);
    const classes = new Map<string, Case & { action: TaskDeliveryActionKind }>();
    let productRows = 0;
    for (const entry of cases) for (const action of entry.actions) {
      productRows++;
      const key = classOf(entry, action);
      if (!classes.has(key)) classes.set(key, { ...entry, action });
    }
    const runs = [...classes.values()];
    const built = await build(runs);
    let ran = 0;
    // Each class is its own task, so classes run side by side on the pool.
    const runClass = async (index: number) => {
      const run = runs[index]!, row = built[index]!, label = `${run.action} on ${JSON.stringify(row.facts)}${row.away ? ` (task ${row.away})` : ""}${row.change ? ` (${row.change})` : ""}`;
      const stored = (await getTaskOutbox(row.id))!;
      const facts = await db.transaction(tx => taskDeliveryFactsInTransaction(tx, stored, { lock: false }));
      assert.deepEqual(facts, row.facts, `${label}: the stored row has the facts it was built from`);
      const target = (await getTaskDeliveryStatus(owner, row.taskID)).targets.find(candidate => candidate.operationId === row.id);
      assert.deepEqual(target?.actions, run.actions, `${label}: the status offers the function's actions`);
      const answer = await handlers[run.action](row);
      assert.ok(answer.code >= 200 && answer.code < 300, `${label}: ${answer.code} ${JSON.stringify(answer.body)}`);
      const after = (await getTaskOutbox(row.id))!;
      const way = taskDeliveryWay(await db.transaction(tx => taskDeliveryFactsInTransaction(tx, after, { lock: false })));
      assert.ok(way.end === "settled" || way.end === "automatic", `${label}: the row ends or is queued, not ${JSON.stringify(way)}`);
      if (run.action === "remove" && row.facts.address) {
        const deletes = await db.select().from(taskOutbox).where(eq(taskOutbox.taskID, row.taskID));
        assert.ok(deletes.some(other => other.action === "delete" && other.calendarID === row.calendarID && other.externalTaskID === row.nativeID
          && !["completed", "not-needed", "cancelled"].includes(other.status)), `${label}: the copy at the known address is deleted there`);
      }
      ran++;
    };
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { while (next < runs.length) await runClass(next++); }));
    assert.equal(ran, runs.length);
    // Every offered action of the product belongs to a class that ran (the
    // classes come from the same rows, so this guards the run, not the classes).
    const executed = new Set(runs.map(run => classOf(run, run.action)));
    for (const entry of cases) for (const action of entry.actions) assert.ok(executed.has(classOf(entry, action)), `${action} on ${JSON.stringify(entry.facts)}: its class ran`);
    const removedTasks = built.map(row => row.taskID);
    for (let i = 0; i < removedTasks.length; i += 400) await db.delete(tasks).where(inArray(tasks.id, removedTasks.slice(i, i + 400)));
    stopSyncWorkCoordinator();
    console.log(`Task delivery actions PG: ${cases.length} rows a person ends, ${productRows} offered actions in ${ran} classes, each run succeeds: PASS`);
  } finally {
    try {
      await Promise.all([...pools].map(pool => pool.end()));
      await dropOwnedTestDatabase(admin, databaseName, "task_delivery_actions_");
    } finally { connect.mock.restore(); await admin.end(); }
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
