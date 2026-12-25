// A deploy stops the server with SIGTERM while it works. Here the real server
// runs as the image starts it, on a database of its own; the mail server and the
// calendar provider are local and hold their answers back while it is stopped.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { Agent, get, request, type IncomingMessage } from "node:http";
import { eq } from "drizzle-orm";
import { Client } from "pg";
import { CLIENT_VERSION_HEADER, EventSchema, PRODUCT_VERSION } from "@musubi/types";
import type { EventOutboxIntent } from "@musubi/db";
import { checks } from "./handlers/social_account.fixture";
import { calendarServer, deferred, mailServer, refusesConnections, startServer, within, type RunningServer } from "./shutdown_process.fixture";

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Refusing to run outside a test database");
  // Its own database: this server would act on whatever other tests left behind.
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const name = `musubi_shutdown_${randomBytes(8).toString("hex")}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.href;
  process.env.FEDERATION_ALLOW_PRIVATE_HOSTS = "true";
  process.env.CALDAV_ENC_KEY = "ab".repeat(32);

  const smtp = await mailServer(), dav = await calendarServer();
  const env = { ...smtp.env, EXTERNAL_SYNC_INTERVAL_MIN: "0", METRICS_PORT: "0", LOG_LEVEL: "info", MUSUBI_TELEMETRY: "off", SENTRY_DSN: "" };
  const servers: RunningServer[] = [];
  const start = async () => { const server = await startServer(env); servers.push(server); return server; };

  const { migrateDatabase } = await import("@musubi/db/migrate");
  await migrateDatabase();
  const t = await import("@musubi/db");
  const { auth } = await import("@musubi/auth");
  const { encryptSecret } = await import("./sync/crypto");
  const { SHUTDOWN_LIMIT_MS } = await import("./shutdown");
  const { db } = t;
  const { check, finish } = checks();

  async function person() {
    const id = `shutdown-${randomUUID()}`, email = `${id}@example.test`;
    await db.insert(t.user).values({ id, name: "Person", email, emailVerified: true });
    return { id, email };
  }
  const eventOf = (owner: string, calendarID: string) => EventSchema.parse({
    id: randomUUID(), creatorID: owner, organizer: owner, calendars: [calendarID], originCalendarID: calendarID,
    title: "Planning", description: "", location: "", color: "#112233", isAllDay: false, isCanceled: false, recurrence: null,
    start: "2026-10-24T09:00:00.000Z", end: "2026-10-24T10:00:00.000Z",
  });
  /** Somebody who is due a mail about a changed event. */
  async function awaitsMail() {
    const one = await person();
    const calendar = await t.createCalendar({ creatorID: one.id, name: "Own", color: "#112233" });
    const event = eventOf(one.id, calendar.id);
    await t.createEvent(event, event.calendars);
    await db.insert(t.pendingNotifications).values({ userID: one.id, kind: "event_changed", subjectID: event.id, dueAt: new Date(),
      payload: { kind: "moved", title: event.title, isAllDay: false, start: "2026-10-24T09:00:00.000Z" } });
    return one;
  }
  /** An event saved here that the calendar provider does not have yet. */
  async function awaitsDelivery() {
    const { id: owner } = await person();
    const account = await t.saveCaldavAccount(owner, `${dav.origin}/`, "fixture", encryptSecret("fixture-password"));
    const calendar = await t.createCalendar({ creatorID: owner, name: "Connected", color: "#112233" });
    const externalCalendarID = `${dav.origin}/dav/${randomUUID()}/`;
    const [source] = await db.insert(t.externalCalendars).values({ calendarID: calendar.id, provider: "caldav", userID: owner,
      accountID: account.id, externalCalendarID, providerAccessRole: "owner", providerAccessRevision: 1 }).returning();
    const event = eventOf(owner, calendar.id), id = randomUUID();
    const intent: EventOutboxIntent = { id, actorID: owner, mutationID: randomUUID(), position: 0, eventID: event.id, calendarID: calendar.id,
      externalCalendarLinkID: source!.id, provider: "caldav", userID: owner, accountID: account.id, externalCalendarID,
      action: "create", payload: { event, createIdentityVersion: 1 } };
    await t.createEvent(event, event.calendars, [intent]);
    return async () => (await db.select().from(t.eventOutbox).where(eq(t.eventOutbox.id, id)))[0]!;
  }
  const mailsTo = (email: string) => smtp.mails.filter(({ to }) => to === email).length;
  /** Returns once a pass that began after this call has sent everything due. */
  async function passOfMails() {
    for (let i = 0; i < 2; i += 1) {
      const arrived = deferred();
      const { email } = await awaitsMail();
      smtp.mail.onMessage = (to) => { if (to === email) arrived.resolve(); return undefined; };
      if (mailsTo(email)) arrived.resolve();
      await within(15_000, "the next mail", arrived.promise);
    }
    smtp.mail.onMessage = undefined;
  }
  const lockIsFree = async () => {
    const client = new Client({ connectionString: url.href });
    await client.connect();
    const { rows } = await client.query("SELECT count(*)::int AS held FROM pg_locks WHERE locktype = 'advisory' AND classid = 1297437525 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
    await client.end();
    return rows[0].held === 0;
  };

  await check("every Compose file passes a stop on at once and leaves the API more time than it takes", async () => {
    const root = new URL("../../../", import.meta.url);
    const files = readdirSync(root).filter((file) => /^docker-compose.*\.yml$/.test(file));
    assert.ok(files.length >= 4);
    for (const file of files) {
      const api = /^ {2}api:\n((?: {4}.*\n|\n)+)/m.exec(readFileSync(new URL(file, root), "utf8"))?.[1];
      const seconds = Number(/^ {4}stop_grace_period: (\d+)s$/m.exec(api ?? "")?.[1]);
      assert.ok(seconds * 1000 >= SHUTDOWN_LIMIT_MS + 5_000, file);
      assert.match(api ?? "", /^ {4}init: true$/m, file);
    }
  });

  await check("a mail on its way when the server stops is sent once", async () => {
    const { email } = await awaitsMail();
    const received = deferred(), answer = deferred();
    smtp.mail.onMessage = (to) => { if (to !== email) return; received.resolve(); return answer.promise; };
    const first = await start();
    await within(15_000, "the mail", received.promise);
    const stopping = await first.stop();
    answer.resolve();
    const { code, signal } = await stopping.end();
    smtp.mail.onMessage = undefined;
    const second = await start();
    await passOfMails();
    await (await second.stop()).end();
    assert.deepEqual({ mails: mailsTo(email), code, signal }, { mails: 1, code: 0, signal: null });
  });

  await check("nobody else is mailed once the server stops, and the next one mails them", async () => {
    const people = [await awaitsMail(), await awaitsMail(), await awaitsMail()];
    const received = deferred(), answer = deferred();
    smtp.mail.onMessage = () => { received.resolve(); return answer.promise; };
    const first = await start();
    await within(15_000, "the mail", received.promise);
    const stopping = await first.stop();
    answer.resolve();
    await stopping.end();
    smtp.mail.onMessage = undefined;
    const sent = () => people.map(({ email }) => mailsTo(email)).sort();
    assert.deepEqual(sent(), [0, 0, 1]);
    const second = await start();
    await passOfMails();
    await (await second.stop()).end();
    assert.deepEqual(sent(), [1, 1, 1]);
  });

  await check("a mail that outlives its request is sent before the server ends", async () => {
    const { email } = await person();
    const received = deferred(), answer = deferred();
    smtp.mail.onMessage = (to) => { if (to !== email) return; received.resolve(); return answer.promise; };
    const server = await start();
    const body = JSON.stringify({ email, type: "sign-in" });
    const asked = request(`${server.origin}/api/auth/email-otp/send-verification-otp`,
      { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } });
    asked.on("error", () => undefined);
    asked.end(body);
    await within(15_000, "the mail", received.promise);
    // Whoever asked is gone: from here on only the mail itself is left to wait for.
    asked.destroy();
    const stopping = await server.stop();
    // An idle server ends well within this time.
    const waited = await Promise.race([server.exited.then(() => false), new Promise<true>((resolve) => { setTimeout(resolve, 2_000, true); })]);
    answer.resolve();
    const { code } = await stopping.end();
    smtp.mail.onMessage = undefined;
    assert.deepEqual({ waited, code, sent: server.output().includes("email.sent") }, { waited: true, code: 0, sent: true });
  });

  await check("a provider write on its way when the server stops ends confirmed", async () => {
    const running = await awaitsDelivery();
    const received = deferred(), answer = deferred(), before = dav.calendar.puts;
    dav.calendar.onPut = () => { received.resolve(); return answer.promise; };
    const server = await start();
    await within(15_000, "the write", received.promise);
    const waiting = await awaitsDelivery();
    const stopping = await server.stop();
    answer.resolve();
    const { code } = await stopping.end();
    dav.calendar.onPut = undefined;
    const row = await running();
    assert.deepEqual({ status: row.status, uncertain: row.uncertain, puts: dav.calendar.puts - before, code },
      { status: "completed", uncertain: false, puts: 1, code: 0 });
    assert.equal((await waiting()).attempts, 0, "a write that had not begun is left for the next server");
    assert.equal(await lockIsFree(), true);
  });

  await check("streams end, answers finish and new requests are refused for now, never as signed out", async () => {
    const { id } = await person();
    const { token } = await (await auth.$context).internalAdapter.createSession(id);
    const headers = { authorization: `Bearer ${token}`, [CLIENT_VERSION_HEADER]: PRODUCT_VERSION };
    // A write keeps the server from ending before the refusals are seen.
    await awaitsDelivery();
    const received = deferred(), answer = deferred();
    dav.calendar.onPut = () => { received.resolve(); return answer.promise; };
    const server = await start();
    await within(15_000, "the write", received.promise);
    const [stream] = await once(get(`${server.origin}/api/stream`, { headers }), "response") as [IncomingMessage];
    assert.equal(stream.statusCode, 200);
    const streamEnd = once(stream.resume(), "end");
    // Its body arrives only after the signal, so its connection stays open.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const slow = request(`${server.origin}/api/v1/calendars`, { agent, method: "POST", headers: { ...headers, "content-type": "application/json", "content-length": "2", expect: "100-continue" } });
    slow.flushHeaders();
    await within(5_000, "the request", once(slow, "continue"));

    const stopping = await server.stop();
    await within(5_000, "the end of the stream", streamEnd);
    assert.equal(await refusesConnections(server.port), true);
    const answered = once(slow, "response") as Promise<[IncomingMessage]>;
    slow.end("{}");
    const [response] = await within(5_000, "the answer", answered);
    assert.equal(response.headers.connection, "close");
    assert.notEqual(response.statusCode, 401);
    response.resume();
    answer.resolve();
    dav.calendar.onPut = undefined;
    assert.equal((await stopping.end()).code, 0);
    agent.destroy();
  });

  await check("neither a silent provider, nor an endless request, nor a second signal holds the exit beyond the limit", async () => {
    await awaitsDelivery();
    const received = deferred(), never = deferred();
    dav.calendar.onPut = () => { received.resolve(); return never.promise; };
    const server = await start();
    await within(15_000, "the write", received.promise);
    // The write gives up by itself before the limit; a body that never arrives does not.
    const endless = request(`${server.origin}/api/v1/server`, { method: "POST", headers: { "content-type": "application/json", "content-length": "2", expect: "100-continue" } });
    endless.on("error", () => undefined);
    endless.flushHeaders();
    await within(5_000, "the request", once(endless, "continue"));
    const stopping = await server.stop();
    server.child.kill("SIGTERM");
    server.child.kill("SIGINT");
    const { code, ms } = await stopping.end();
    never.resolve();
    dav.calendar.onPut = undefined;
    assert.equal(code, 1);
    assert.ok(ms >= SHUTDOWN_LIMIT_MS && ms < SHUTDOWN_LIMIT_MS + 2_000, `${Math.round(ms)} ms`);
    assert.match(server.output(), /server\.stop_incomplete/);
    assert.equal(await lockIsFree(), true);
  });

  await check("an idle server ends at once", async () => {
    // The writes above are due again; a server that has nothing to do has none.
    await db.delete(t.eventOutbox);
    const server = await start();
    const { code, ms } = await (await server.stop("SIGINT")).end();
    assert.equal(code, 0);
    assert.ok(ms < 2_000, `${Math.round(ms)} ms`);
  });

  for (const server of servers) await server.kill();
  smtp.close();
  dav.close();
  await db.$client.end();
  await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.end();
  finish("shutdown");
}

void main().then(() => process.exit(0), (error: unknown) => { console.error(error); process.exit(1); });
