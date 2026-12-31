import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { SettingsSchema } from "@musubi/types";
import { dropIdleDatabase } from "../../sync-reference/conformance/sessions.mjs";
import { migrateUpTo } from "../../../packages/db/src/queries/migration.fixture";
import { call, listen } from "./handlers/handler.fixture";
import type { CalendarAdapter, ExternalCalendarInfo, NormalizedChange } from "./sync/adapter";

// The parts a person turns off for themselves, and the services an operator
// does not offer.

async function parts(userID: string, other: string) {
  const { db, getUserSettings } = await import("@musubi/db");
  const { config } = await import("@musubi/config");
  const { handlerGetSettings, handlerPatchSettings, handlerSaveSettings } = await import("./handlers/settings");
  const hidden = async (id: string) => {
    const { hiddenPartsWeb, hiddenPartsPhone } = SettingsSchema.parse((await call(handlerGetSettings, id)).body);
    return { web: hiddenPartsWeb, phone: hiddenPartsPhone };
  };
  const patch = async (value: unknown) => call(handlerPatchSettings, userID,
    { body: { baseRevision: (await getUserSettings(userID)).revision, patch: value } });

  assert.deepEqual(await hidden(userID), { web: [], phone: [] }, "Everything is on for settings from before the columns");
  const [mine, others] = [await listen(userID), await listen(other)];
  assert.equal((await patch({ hiddenPartsWeb: ["people"] })).status, 200);
  assert.equal((await patch({ hiddenPartsPhone: ["calendar", "people"] })).status, 200);
  assert.deepEqual(await hidden(userID), { web: ["people"], phone: ["calendar", "people"] }, "The web and the phone are set apart");
  assert.deepEqual(mine.messages.map(({ type }) => type), ["settings_updated", "settings_updated"]);
  assert.deepEqual(others.messages, []);
  mine.close();
  others.close();

  // A phone from before the fields saves its whole settings.
  const { hiddenPartsWeb: _web, hiddenPartsPhone: _phone, defaultEventCalendar: _event, defaultTaskCalendar: _task, ...old } = SettingsSchema.parse(await getUserSettings(userID));
  assert.equal((await call(handlerSaveSettings, userID, { body: { ...old, theme: "dark" } })).status, 200);
  assert.deepEqual(await hidden(userID), { web: ["people"], phone: ["calendar", "people"] });

  const defaults = async () => {
    const { defaultEventCalendar, defaultTaskCalendar } = SettingsSchema.parse((await call(handlerGetSettings, userID)).body);
    return [defaultEventCalendar, defaultTaskCalendar];
  };
  assert.deepEqual(await defaults(), [null, null], "Settings from before the columns name no calendar");
  const [forEvents, elsewhere] = [randomUUID(), randomUUID()];
  assert.equal((await patch({ defaultEventCalendar: forEvents })).status, 200);
  assert.deepEqual((await patch({ defaultTaskCalendar: elsewhere })).body.value.defaultTaskCalendar, elsewhere, "A calendar on another server is saved too");
  await call(handlerSaveSettings, userID, { body: { ...old, theme: "dark" } });
  assert.deepEqual(await defaults(), [forEvents, elsewhere], "An old phone's whole settings keep them");
  await patch({ defaultEventCalendar: null });
  assert.deepEqual(await defaults(), [null, elsewhere]);

  await assert.rejects(patch({ hiddenPartsWeb: ["calendar", "tasks", "people"] }), { kind: "BadRequest" });
  config.api.services = ["calendar", "tasks"];
  await assert.rejects(patch({ hiddenPartsWeb: ["calendar", "tasks"] }), { kind: "BadRequest" }, "The last part this server offers stays on");
  config.api.services = ["calendar", "tasks", "people"];
  assert.deepEqual(await hidden(userID), { web: ["people"], phone: ["calendar", "people"] });
  await db.$client.query('delete from "user" where id = $1', [userID]);
  assert.equal((await db.$client.query("select 1 from user_settings where id = $1", [userID])).rowCount, 0);
}

async function services(userID: string, readerID: string) {
  const { db, events, getUserExternalCalendars, tasks, saveCaldavAccount } = await import("@musubi/db");
  const { handlerGetCalendars } = await import("./handlers/calendars");
  const { config } = await import("@musubi/config");
  const { syncProvider, syncProviderCollection } = await import("./sync/engine");
  const { deliverTaskOutbox } = await import("./sync/task_delivery");
  const account = { id: (await saveCaldavAccount(userID, "https://calendar.example.test/", "fixture", "secret")).id, label: "Fixture" };
  const collection = (externalId: string, supportsEvents: boolean, supportsTasks: boolean): ExternalCalendarInfo =>
    ({ externalId, name: externalId, color: "#7A8BA3", supportsEvents, supportsTasks, caldavAccess: { read: true, readFreeBusy: true } });
  let offered = [collection("mixed", true, true), collection("events", true, false), collection("list", false, true)];
  let version = 1;
  let reads: [string, string | null][] = [];
  let unreachable = false;
  const adapter = {
    provider: "caldav",
    async listCalendars() { return { calendars: offered, taskListsComplete: true }; },
    async fetchChanges(_user: string, _account: string, id: string, cursor: string | null) {
      reads.push([id, cursor]);
      if (unreachable) throw new Error("The calendar server does not answer.");
      const info = offered.find(({ externalId }) => externalId === id)!;
      const changes: NormalizedChange[] = [
        ...(info.supportsEvents ? [{ kind: "event" as const, data: { externalId: `${id}-event`, title: `Event ${version}`, isAllDay: false, status: "active" as const,
          description: null, location: null, organizer: null, recurrence: null, url: null,
          start: new Date("2026-09-15T09:00:00Z"), end: new Date("2026-09-15T10:00:00Z"), etag: `"${version}"` } }] : []),
        ...(info.supportsTasks ? [{ kind: "task" as const, data: { externalId: `${id}-task`, title: `Task ${version}`, isAllDay: false, description: null, start: null, due: null,
          completedAt: null, recurrence: null, relatedTo: null, url: null,
          status: "needs-action" as const, percentComplete: 0, priority: 0, sequence: 0, etag: `"${version}"` } }] : []),
      ];
      return { changes, nextCursor: `v${version}`, reset: cursor === null };
    },
  } as unknown as CalendarAdapter;
  const sync = async () => { reads = []; await syncProvider(adapter, userID, account); return Object.fromEntries(reads); };
  const titles = async () => {
    const kept = (table: typeof events | typeof tasks) => db.select({ title: table.title }).from(table).where(and(eq(table.creatorID, userID), isNull(table.deletedAt)));
    return [...await kept(events), ...await kept(tasks)].map(({ title }) => title).sort();
  };

  const readTimes = async (reader = userID) => Object.fromEntries((await call(handlerGetCalendars, reader)).body
    .filter(({ provider }: { provider: string | null }) => provider).map(({ name, ...calendar }: { name: string }) => [name, (calendar as { readAt?: string }).readAt]));

  assert.deepEqual(await sync(), { mixed: null, events: null, list: null });
  await db.$client.query("insert into calendar_members(user_id,calendar_id,role) select $1, calendar_id, 'viewer' from external_calendars where external_calendar_id = 'mixed'", [readerID]);
  const firstRead = await readTimes();
  for (const name of ["mixed", "events", "list"]) assert.ok(Math.abs(Date.now() - Date.parse(firstRead[name]!)) < 60_000);
  assert.deepEqual(await readTimes(readerID), { mixed: undefined }, "Only the owner of the account learns when it was read");
  assert.deepEqual(await titles(), ["Event 1", "Event 1", "Task 1", "Task 1"]);
  unreachable = true;
  await sync().catch(() => undefined);
  assert.deepEqual(await readTimes(), firstRead, "A read that failed is not a read");
  unreachable = false;
  await sync();
  assert.ok(Date.parse((await readTimes()).events!) > Date.parse(firstRead.events!), "A read that found nothing new is one");
  const { rows: [task] } = await db.$client.query(`select t.id, t.revision, e.calendar_id, s.id as source, s.provider_access_revision as access from tasks t
    join external_tasks e on e.task_id = t.id join external_calendars s on s.calendar_id = e.calendar_id where e.external_task_id = 'mixed-task' and t.creator_id = $1`, [userID]);
  const operation = randomUUID();
  await db.$client.query(`insert into task_outbox(id,actor_id,mutation_id,position,task_id,revision,calendar_id,external_calendar_link_id,provider,user_id,account_id,external_calendar_id,external_task_id,provider_access_revision,action,payload)
    values ($1,$2,$3,0,$4,$5,$6,$7,'caldav',$2,$8,'mixed','mixed-task',$9,'delete','{}')`,
  [operation, userID, randomUUID(), task.id, task.revision, task.calendar_id, task.source, account.id, task.access]);

  // Tasks are off, and meanwhile a task list goes away at the provider.
  config.api.services = ["calendar"];
  const listRead = (await readTimes()).list;
  const list = (await getUserExternalCalendars("caldav", userID, account.id)).find(({ externalCalendarID }) => externalCalendarID === "list")!;
  assert.equal((await syncProviderCollection(adapter, userID, account, list)).kind, "complete");
  assert.equal((await readTimes()).list, listRead, "Nothing was read for a service that is off");
  offered = offered.filter(({ externalId }) => externalId !== "list");
  version = 2;
  assert.deepEqual(await sync(), { mixed: "v1", events: "v1" });
  assert.deepEqual(await titles(), ["Event 2", "Event 2", "Task 1", "Task 1"], "Tasks are neither changed nor removed");
  assert.deepEqual(await sync(), { mixed: "v2", events: "v2" });
  await deliverTaskOutbox(operation, () => { throw new Error("A service that is off writes nothing"); });
  assert.deepEqual((await db.$client.query("select status, attempts from task_outbox where id = $1", [operation])).rows, [{ status: "pending", attempts: 0 }]);
  await db.$client.query("delete from task_outbox where id = $1", [operation]);

  config.api.services = ["calendar", "tasks", "people"];
  assert.deepEqual(await sync(), { mixed: null, events: "v2" }, "What the tasks missed is read whole");
  assert.deepEqual(await titles(), ["Event 2", "Event 2", "Task 2"]);
  assert.deepEqual(await sync(), { mixed: "v2", events: "v2" });
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use only a disposable PostgreSQL database.");
  const url = new URL(process.env.DATABASE_URL!);
  const name = `musubi_parts_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  try {
    url.pathname = `/${name}`;
    process.env.DATABASE_URL = url.toString();
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
      await migrateUpTo(pool, "0095_calendar_member_takes_my_time");
      const [ada, bo, guest] = [randomUUID(), randomUUID(), randomUUID()];
      for (const id of [ada, bo, guest]) await pool.query('insert into "user"(id,name,email) values ($1,$1,$2)', [id, `${id}@example.test`]);
      await pool.query("insert into user_settings(id,theme) values ($1,'light')", [ada]);
      await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../../../packages/db/drizzle", import.meta.url)) });
      const { db } = await import("@musubi/db");
      try {
        await parts(ada, bo);
        await services(bo, guest);
      } finally { await db.$client.end(); }
    } finally { await pool.end(); }
  } finally {
    await dropIdleDatabase((text: string, values: unknown[]) => admin.query(text, values), name);
    await admin.end();
  }
  console.log("Parts a person turns off and services a server does not offer: OK");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
