import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const CONVERT_ONLY = "--convert-only";
const shadow = () => `fed_${randomUUID()}`;
const userWriter = (pool: pg.Pool) => (id: string, email: string, external: boolean, verified = false) => pool.query(
  'insert into "user"(id,name,email,is_external,home_server,email_verified) values ($1,$1,$2,$3,$4,$5)',
  [id, email, external, external ? "https://home.example.test" : null, verified]);

/** Addresses that are already taken when the shadow rows get their generated ones. */
async function seedAddresses(pool: pg.Pool) {
  const addUser = userWriter(pool);
  const taken = shadow(), first = shadow(), second = shadow(), same = shadow(), reserved = shadow();
  await addUser(taken, "taken@example.test", true);
  await addUser(randomUUID(), `${taken}@federated.invalid`, false);
  // Two shadow rows, one holding the address the other is about to get.
  await addUser(first, "first@example.test", true);
  await addUser(second, `${first}@federated.invalid`, true);
  await addUser(randomUUID(), "someone@example.test", false);
  await addUser(same, "Someone@example.test", true);
  await addUser(reserved, "Someone@Federated.Invalid", true);
  return {
    async verify() {
      const row = async (id: string) => (await pool.query('select email,contact_email from "user" where id = $1', [id])).rows[0];
      for (const [id, contact] of [[taken, "taken@example.test"], [first, "first@example.test"]] as const) {
        const { email, contact_email } = await row(id);
        assert.match(email, new RegExp(`^${id}\\.[0-9a-f]{32}@federated\\.invalid$`), "A taken address gets a random part");
        assert.equal(contact_email, contact);
      }
      for (const id of [second, reserved])
        assert.deepEqual(await row(id), { email: `${id}@federated.invalid`, contact_email: null }, "An address on the reserved domain is not contact data");
      assert.deepEqual(await row(same), { email: `${same}@federated.invalid`, contact_email: null },
        "The address of a local account is not contact data");
    },
  };
}

type Furnished = { home: string; mirror: string; own: string; event: string; task: string; series: string; occurrence: string };
type Fixture = {
  converted: string; stranger: string; kept: string; guest: string; sharedGuest: string; others: string;
  furnished: Map<string, Furnished>;
};

/**
 * Two converted accounts, of which only one has a confirmed address, and an
 * unconverted shadow. All have the same connections, so each removal is checked
 * on the first two and its absence on the last.
 */
async function seedConnections(pool: pg.Pool) {
  const addUser = userWriter(pool);
  const converted = shadow(), kept = shadow(), guest = shadow(), sharedGuest = shadow(), owner = randomUUID();
  const stranger = shadow();
  const furnished = new Map<string, Furnished>();
  await addUser(converted, "converted@example.test", true, true);
  await addUser(kept, "kept@example.test", true);
  await addUser(guest, "guest@example.test", true);
  await addUser(sharedGuest, "shared-guest@example.test", true);
  await addUser(stranger, "stranger@example.test", true);
  await addUser(owner, "calendar-owner@example.test", false, true);
  const member = (id: string, calendar: string, role: string) =>
    pool.query("insert into calendar_members(user_id,calendar_id,role) values ($1,$2,$3)", [id, calendar, role]);
  const calendar = async (creator: string, name: string, role = "owner") => {
    const id = randomUUID();
    await pool.query("insert into calendars(id,creator_id,name,color) values ($1,$2,$3,'#112233')", [id, creator, name]);
    await member(creator, id, role);
    return id;
  };
  const others = await calendar(owner, "Someone else's");
  for (const id of [converted, kept, stranger, sharedGuest]) await member(id, others, "editor");
  for (const id of [converted, kept, stranger, guest, sharedGuest])
    await pool.query("insert into member_tokens(user_id,token_hash) values ($1,$2)", [id, `hash-${id}`]);
  await pool.query("insert into calendar_invites(calendar_id) values ($1)", [others]);
  for (const id of [converted, stranger]) {
    await pool.query("insert into account(id,account_id,provider_id,user_id,updated_at) values ($1,$1,'google',$2,now())", [randomUUID(), id]);
    await pool.query("insert into session(id,token,user_id,expires_at,updated_at) values ($1,$1,$2,now() + interval '1 day',now())", [randomUUID(), id]);
  }

  for (const id of [converted, kept, stranger]) {
    const home = await calendar(id, "Home"), mirror = await calendar(id, "Mirror", "viewer");
    const own = randomUUID(), event = randomUUID(), task = randomUUID(), account = randomUUID(), link = randomUUID();
    const series = randomUUID(), occurrence = randomUUID();
    furnished.set(id, { home, mirror, own, event, task, series, occurrence });
    if (id === converted) for (const invited of [guest, sharedGuest]) await member(invited, home, "editor");
    await pool.query("insert into calendar_invites(calendar_id) values ($1)", [home]);
    await pool.query(`insert into events(id,creator_id,name,color,start_at,end_at,organizer,origin_calendar_id)
      values ($1,$2,'Mirrored','#112233',now(),now(),'Fixture',$3)`, [event, id, mirror]);
    await pool.query(`insert into events(id,creator_id,name,color,start_at,end_at,organizer,origin_calendar_id)
      values ($1,$2,'Own','#112233',now(),now(),'Fixture',$3)`, [own, id, home]);
    await pool.query("insert into calendar_events(event_id,calendar_id) values ($1,$2)", [own, home]);
    for (const target of [home, mirror]) await pool.query("insert into calendar_events(event_id,calendar_id) values ($1,$2)", [event, target]);
    // An imported series with one changed occurrence, which the person also put in their own calendar.
    await pool.query(`insert into events(id,creator_id,name,color,start_at,end_at,organizer,origin_calendar_id,recurrence)
      values ($1,$2,'Series','#112233',now(),now(),'Fixture',$3,'RRULE:FREQ=DAILY;COUNT=5')`, [series, id, mirror]);
    await pool.query(`insert into events(id,creator_id,name,color,start_at,end_at,organizer,origin_calendar_id,series_id,original_start)
      values ($1,$2,'Changed','#112233',now(),now(),'Fixture',$3,$4,'{"kind":"instant","value":"2030-01-02T10:00:00.000Z"}')`, [occurrence, id, mirror, series]);
    for (const [target, linked] of [[mirror, series], [mirror, occurrence], [home, occurrence]])
      await pool.query("insert into calendar_events(event_id,calendar_id) values ($1,$2)", [linked, target]);
    await pool.query("insert into tasks(id,creator_id,calendar_id,origin_calendar_id,title) values ($1,$2,$3,$3,'Mirrored')", [task, id, mirror]);
    await pool.query("insert into calendar_tasks(task_id,calendar_id) values ($1,$2)", [task, mirror]);
    // One link it made to someone else's event, one a guest made to its own.
    const foreign = randomUUID();
    await pool.query(`insert into events(id,creator_id,name,color,start_at,end_at,organizer,origin_calendar_id)
      values ($1,$2,'Foreign','#112233',now(),now(),'Fixture',$3)`, [foreign, owner, others]);
    await pool.query("insert into calendar_events(event_id,calendar_id) values ($1,$2)", [foreign, others]);
    for (const [target, by] of [[foreign, id], [event, guest]])
      await pool.query("insert into event_shares(event_id,token,mode,created_by) values ($1,$2,'public',$3)", [target, randomUUID(), by]);
    await pool.query("insert into musubi_accounts(user_id,server,remote_user_id,encrypted_token) values ($1,'https://elsewhere.example.test','remote','x')", [id]);
    await pool.query("insert into caldav_accounts(id,user_id,server_url,username,encrypted_password) values ($1,$2,'https://dav.example.test/','fixture','x')", [account, id]);
    await pool.query("insert into external_calendars(id,provider,user_id,account_id,calendar_id,external_calendar_id) values ($1,'caldav',$2,$3,$4,'/cal/')", [link, id, account, mirror]);
    await pool.query("insert into external_events(provider,event_id,calendar_id,external_calendar_id,external_event_id) values ('caldav',$1,$2,'/cal/','/cal/event.ics')", [event, mirror]);
    await pool.query("insert into external_tasks(provider,task_id,calendar_id,external_calendar_id,external_task_id) values ('caldav',$1,$2,'/cal/','/cal/task.ics')", [task, mirror]);
    for (const [position, status] of ["attempting", "completed"].entries()) {
      await pool.query(`insert into event_outbox(id,actor_id,mutation_id,position,event_id,revision,calendar_id,external_calendar_link_id,provider,user_id,account_id,external_calendar_id,action,payload,status,lease_token,lease_until)
        values ($1,$2,$3,$4,$5,1,$6,$7,'caldav',$2,$8,'/cal/','update','{}',$9,$1,now())`, [randomUUID(), id, link, position, event, mirror, link, account, status]);
      await pool.query(`insert into task_outbox(id,actor_id,mutation_id,position,task_id,revision,calendar_id,external_calendar_link_id,provider,user_id,account_id,external_calendar_id,provider_access_revision,action,payload,status,lease_token,lease_until)
        values ($1,$2,$3,$4,$5,1,$6,$7,'caldav',$2,$8,'/cal/',0,'update','{}',$9,$1,now())`, [randomUUID(), id, link, position, task, mirror, link, account, status]);
    }
  }
  return { converted, stranger, kept, guest, sharedGuest, others, furnished };
}

/** Rows of everything a conversion or a proof may remove, by where they are. */
async function access(pool: pg.Pool, id: string, { home, mirror, event, task }: Furnished) {
  const count = async (query: string, value: string) => Number((await pool.query(`select count(*) from ${query}`, [value])).rows[0].count);
  const owned = Object.fromEntries(await Promise.all(["account", "session", "member_tokens", "musubi_accounts", "caldav_accounts", "external_calendars"]
    .map(async (table) => [table, await count(`${table} where user_id = $1`, id)])));
  return {
    ...owned,
    shares_of_its_events: await count("event_shares where event_id = $1", event),
    shares_it_made: await count("event_shares where created_by = $1", id),
    invites: await count("calendar_invites where calendar_id = $1", home),
    event_mappings: await count("external_events where event_id = $1", event),
    task_mappings: await count("external_tasks where task_id = $1", task),
    mirrors: await count("calendars where id = $1", mirror),
    mirrored_events: await count("events where id = $1 and deleted_at is null", event),
    mirrored_tasks: await count("tasks where id = $1 and deleted_at is null", task),
    members_of_home: await count("calendar_members where calendar_id = $1", home),
  };
}
const NOTHING_CONNECTED = {
  member_tokens: 0, musubi_accounts: 0, caldav_accounts: 0, external_calendars: 0, shares_of_its_events: 0, shares_it_made: 0,
  invites: 0, event_mappings: 0, task_mappings: 0, mirrors: 0, mirrored_events: 0, mirrored_tasks: 0, members_of_home: 1,
};
const EVERYTHING_CONNECTED = {
  member_tokens: 1, musubi_accounts: 1, caldav_accounts: 1, external_calendars: 1, shares_of_its_events: 1, shares_it_made: 1,
  invites: 1, event_mappings: 1, task_mappings: 1, mirrors: 1, mirrored_events: 1, mirrored_tasks: 1,
};

async function verifyConnections(pool: pg.Pool, { converted, stranger, kept, guest, sharedGuest, others, furnished }: Fixture) {
  const members = async (calendar: string) =>
    (await pool.query("select user_id from calendar_members where calendar_id = $1", [calendar])).rows.map((row) => row.user_id).sort();
  for (const id of [converted, stranger, kept]) {
    const connected = id === kept, { home, mirror, own, series, occurrence } = furnished.get(id)!;
    assert.deepEqual(await access(pool, id, furnished.get(id)!), connected
      ? { account: 0, session: 0, ...EVERYTHING_CONNECTED, members_of_home: 1 }
      : { account: 1, session: 1, ...NOTHING_CONNECTED },
    connected ? "An unconverted shadow keeps everything" : "A converted account keeps only its ways to sign in");
    assert.equal((await pool.query("select 1 from events where id = $1 and deleted_at is null and origin_calendar_id = $2", [own, home])).rowCount, 1,
      "The person's own events stay");
    assert.deepEqual((await pool.query(`select e.id = $1 as master, e.series_id, e.deleted_at is not null as removed, array_agg(c.calendar_id::text order by c.calendar_id = $3) as calendars
      from events e left join calendar_events c on c.event_id = e.id where e.id in ($1,$2) group by e.id order by 1`, [series, occurrence, mirror])).rows, [
      { master: false, series_id: series, removed: !connected, calendars: connected ? [home, mirror] : [home] },
      { master: true, series_id: null, removed: !connected, calendars: connected ? [mirror] : [null] },
    ], "A series keeps its row for as long as an occurrence in another calendar needs it");
    assert.deepEqual(await members(home), [id], "Only the creator is left in the calendar");
    for (const [table, closed] of [["event_outbox", "cancelled"], ["task_outbox", "blocked"]] as const) {
      const rows = (await pool.query(`select status,error_code,uncertain,lease_token is null and lease_until is null as released from ${table} where user_id = $1 order by position`, [id])).rows;
      assert.deepEqual(rows[0], connected
        ? { status: "attempting", error_code: null, uncertain: false, released: false }
        : { status: closed, error_code: "destination-disconnected", uncertain: true, released: true }, `${table}: an open write`);
      assert.deepEqual(rows[1], { status: "completed", error_code: null, uncertain: false, released: false }, `${table}: a finished write is history`);
    }
  }
  const tokens = (await pool.query("select user_id from member_tokens where user_id = any($1)", [[guest, sharedGuest]])).rows;
  assert.deepEqual(tokens, [{ user_id: sharedGuest }], "Only a guest left without any calendar loses the member token");
  assert.deepEqual((await pool.query("select created_by from calendar_invites where calendar_id = $1", [others])).rows, [{ created_by: null }],
    "An older invite to another person's calendar stays, without a creator");
  assert.equal((await members(others)).length, 5, "Other people's calendars keep their members");
}

const waiting = async (pool: pg.Pool) =>
  (await pool.query('select id from "user" where not is_external and home_server is not null order by id')).rows.map((row) => row.id as string);

/** One pass over the waiting accounts, as the server does after its start. */
async function convert() {
  const { finishMemberConversions } = await import("../index");
  const failures: [string, string][] = [];
  const counted = await finishMemberConversions((id, error) => failures.push([id, String((error as Error).cause ?? error)]));
  return { ...counted, failures };
}

/**
 * The process is killed when a conversion has removed most of the account but
 * has not committed: the account keeps everything and waits for the next run.
 */
async function stoppedInTheMiddle(pool: pg.Pool, { converted, furnished }: Fixture) {
  const connect = furnished.get(converted)!, before = await access(pool, converted, connect);
  const blocker = await pool.connect();
  try {
    await blocker.query("begin");
    await blocker.query("select 1 from calendar_invites where calendar_id = $1 for update", [connect.home]);
    const server = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), CONVERT_ONLY], { stdio: "inherit" });
    const exited = new Promise<string | null>((resolve) => server.once("exit", (_code, signal) => resolve(signal)));
    let running = true;
    void exited.then(() => { running = false; });
    const blocked = async () => (await pool.query(`select 1 from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query like 'delete from "calendar_invites"%'`)).rowCount === 1;
    while (!await blocked()) assert.ok(running, "The conversion ended before it reached the held invite");
    server.kill("SIGKILL");
    assert.equal(await exited, "SIGKILL");
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
  assert.deepEqual(await access(pool, converted, connect), before, "An interrupted conversion removes nothing");
  assert.ok((await waiting(pool)).includes(converted), "The account still waits for its conversion");
}

/** An account whose conversion always fails loses only what it shares and keeps its mark; all others are finished beside it. */
async function alwaysFailing(pool: pg.Pool, { converted, furnished }: Fixture) {
  const connect = furnished.get(converted)!, before = await access(pool, converted, connect);
  await pool.query(`create function refuse_conversion() returns trigger language plpgsql as $$ begin raise exception 'injected failure'; end $$`);
  await pool.query(`create trigger refuse_conversion before update on "user" for each row
    when (old.id = '${converted}' and old.home_server is not null and new.home_server is null) execute function refuse_conversion()`);
  const others = (await waiting(pool)).length - 1;
  assert.ok(others > 0, "Healthy accounts wait beside the failing one");
  const failures = [[converted, "error: injected failure"]];
  assert.deepEqual(await convert(), { finished: others, failed: 1, failures }, "One failure does not hold up the others");
  assert.deepEqual(await convert(), { finished: 0, failed: 1, failures }, "The next run tries it again");
  assert.deepEqual(await access(pool, converted, connect),
    { ...before, invites: 0, members_of_home: 1, shares_it_made: 0, shares_of_its_events: 0 },
    "Other people's access has ended, everything else waits with the account");
  assert.deepEqual(await waiting(pool), [converted], "Only the failing account still waits");
  await pool.query('drop trigger refuse_conversion on "user"');
}

/** What an account connects after its conversion is its own: a later run keeps it, the first proof of the address does not. */
async function laterProof(pool: pg.Pool, { stranger, others, furnished }: Fixture) {
  const { proveUserAddress } = await import("../index");
  const connect = furnished.get(stranger)!;
  await pool.query("insert into musubi_accounts(user_id,server,remote_user_id,encrypted_token) values ($1,'https://elsewhere.example.test','remote','x')", [stranger]);
  for (const calendar of [connect.home, others]) await pool.query("insert into calendar_invites(calendar_id,created_by) values ($1,$2)", [calendar, stranger]);
  assert.deepEqual(await convert(), { finished: 0, failed: 0, failures: [] });
  const converted = { account: 1, session: 1, ...NOTHING_CONNECTED };
  assert.deepEqual(await access(pool, stranger, connect), { ...converted, musubi_accounts: 1, invites: 1 }, "A later run converts nobody again");

  assert.equal((await proveUserAddress(stranger, 60)).proved, true);
  assert.deepEqual(await access(pool, stranger, connect), { ...converted, account: 0, session: 0 }, "The first proof ends the earlier sign-ins too");
  assert.deepEqual((await pool.query("select created_by from calendar_invites where calendar_id = $1", [others])).rows, [{ created_by: null }],
    "It withdraws the invite the account made elsewhere, and no other");
  assert.equal((await pool.query("select 1 from events where id = $1 and deleted_at is null", [connect.own])).rowCount, 1);
  assert.equal((await pool.query("select 1 from calendar_members where user_id = $1", [stranger])).rowCount, 2, "Own calendars and memberships stay");
}

// Upgrades a populated 0087 database: shadow accounts leave the sign-in
// namespace, and one a verified sign-in already reached becomes local.
async function upgrade(pool: pg.Pool, start: () => Promise<void>, directory: string) {
  const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
  const journal = JSON.parse(await readFile(resolve(migrations, "meta/_journal.json"), "utf8"));
  const previous = journal.entries.filter((entry: { idx: number }) => entry.idx < 88);
  assert.equal(previous.at(-1)?.tag, "0087_project_news");
  await mkdir(resolve(directory, "meta"));
  await writeFile(resolve(directory, "meta/_journal.json"), JSON.stringify({ ...journal, entries: previous }));
  for (const entry of previous) await copyFile(resolve(migrations, `${entry.tag}.sql`), resolve(directory, `${entry.tag}.sql`));
  await migrate(drizzle(pool), { migrationsFolder: directory });

  const addUser = userWriter(pool);
  const local = randomUUID(), clean = shadow(), generated = shadow();
  const verified = shadow(), linked = shadow(), signedIn = shadow();
  const reached = [verified, linked, signedIn], everyone = [local, clean, generated, ...reached];
  await addUser(local, "local@example.test", false, true);
  await addUser(clean, "Clean@example.test", true);
  await addUser(generated, `federated+${generated.slice(4, 12)}@home.example.test`, true);
  await addUser(verified, "verified@example.test", true, true);
  await addUser(linked, "linked@example.test", true);
  await addUser(signedIn, "signed-in@example.test", true);
  await pool.query("insert into account(id,account_id,provider_id,user_id,updated_at) values ($1,$1,'google',$2,now())", [randomUUID(), linked]);
  for (const id of [local, signedIn])
    await pool.query("insert into session(id,token,user_id,expires_at,updated_at) values ($1,$1,$2,now() + interval '1 day',now())", [randomUUID(), id]);
  for (const id of everyone) {
    const calendar = randomUUID();
    await pool.query("insert into calendars(id,creator_id,name,color) values ($1,$2,'Own','#112233')", [calendar, id]);
    await pool.query("insert into calendar_members(user_id,calendar_id,role) values ($1,$2,'owner')", [id, calendar]);
    await pool.query("insert into calendar_invites(calendar_id) values ($1)", [calendar]);
    await pool.query("insert into push_subscriptions(user_id,endpoint,p256dh,auth) values ($1,$2,'key','auth')", [id, `https://push.example.test/${id}`]);
    if (id !== local) await pool.query("insert into member_tokens(user_id,token_hash) values ($1,$2)", [id, `hash-${id}`]);
  }

  const connections = await seedConnections(pool);
  const addresses = await seedAddresses(pool);

  await start();
  assert.deepEqual(await waiting(pool), [...reached, connections.converted, connections.stranger].sort(), "The start leaves the conversions for later");
  await stoppedInTheMiddle(pool, connections);
  await alwaysFailing(pool, connections);
  assert.deepEqual(await convert(), { finished: 1, failed: 0, failures: [] }, "The account is finished once nothing stops it");

  const users = new Map((await pool.query('select id,email,contact_email,is_external,home_server from "user"')).rows.map(({ id, ...row }) => [id, row]));
  const localRow = (email: string) => ({ email, contact_email: null, is_external: false, home_server: null });
  const shadowRow = (id: string, contact: string | null) =>
    ({ email: `${id}@federated.invalid`, contact_email: contact, is_external: true, home_server: "https://home.example.test" });
  assert.deepEqual(users.get(local), localRow("local@example.test"), "A local account is untouched");
  assert.deepEqual(users.get(clean), shadowRow(clean, "Clean@example.test"), "A claimed address moves to contact data");
  assert.deepEqual(users.get(generated), shadowRow(generated, null), "A generated collision address is not contact data");
  assert.deepEqual(users.get(verified), localRow("verified@example.test"), "A proved mailbox makes the account local");
  assert.deepEqual(users.get(linked), localRow("linked@example.test"), "A linked provider account makes the account local");
  assert.deepEqual(users.get(signedIn), localRow("signed-in@example.test"), "A signed-in account becomes local");

  const owners = async (query: string) => (await pool.query(query)).rows.map((row) => row.user_id).filter((id) => everyone.includes(id)).sort();
  assert.deepEqual(await owners("select user_id from member_tokens"), [clean, generated].sort(), "Only untouched shadows keep a member token");
  assert.deepEqual(await owners("select user_id from push_subscriptions"), [local, clean, generated].sort());
  assert.deepEqual(await owners("select c.creator_id as user_id from calendar_invites i join calendars c on c.id = i.calendar_id"), [local, clean, generated].sort());
  assert.deepEqual(await owners("select user_id from session"), [local, signedIn].sort(), "Existing sessions survive");
  assert.deepEqual(await owners("select user_id from account"), [linked]);
  assert.deepEqual(await owners("select user_id from calendar_members"), [...everyone].sort(), "No calendar or membership is lost");
  await verifyConnections(pool, connections);
  await addresses.verify();
  await laterProof(pool, connections);

  // The sign-in column refuses a shadow row with any other address, whichever
  // API version writes it.
  const refused = shadow();
  for (const email of ["claimed@example.test", `federated+${refused.slice(4, 12)}@home.example.test`, "other@federated.invalid"])
    await assert.rejects(addUser(refused, email, true), /user_external_email_check/);
  await addUser(refused, `${refused}@federated.invalid`, true);
  await assert.rejects(pool.query('update "user" set email = $2 where id = $1', [refused, "claimed@example.test"]), /user_external_email_check/);
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use only a disposable PostgreSQL database.");
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "The migration fixture must use local disposable PostgreSQL");
  const name = `musubi_shadow_email_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: url.toString() });
  const directory = await mkdtemp(resolve(tmpdir(), "musubi-shadow-email-"));
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    url.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    // The server's own start-up step works on the configured database, read once at import.
    process.env.DATABASE_URL = url.toString();
    const { db } = await import("../index");
    const { migrateDatabase } = await import("../migrate");
    try { await upgrade(pool, migrateDatabase, directory); }
    finally {
      // The drop may cut connections that are still closing; that must not hide a failed check.
      for (const closing of [db.$client, pool]) closing.on("error", () => {});
      await db.$client.end();
      await pool.end();
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    }
    console.log("shadow e-mail migration self-check: OK");
  } finally {
    await admin.end();
    await rm(directory, { recursive: true, force: true });
  }
}
/** Only the conversions, on the database of the environment, for a process that can be killed. */
async function convertOnly() {
  console.log("conversions in their own process:", await convert());
  await (await import("../index")).db.$client.end();
}
(process.argv[2] === CONVERT_ONLY ? convertOnly() : main()).catch((error) => { console.error(error); process.exitCode = 1; });
