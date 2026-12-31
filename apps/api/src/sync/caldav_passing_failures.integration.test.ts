import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

// Failures of a CalDAV server that pass, over the real engine, Postgres and a
// loopback server: a calendar home that moved, an address that is missing for a
// while, and an outage. None removes data, and each is recorded once.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use an owned disposable database.");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL!).hostname));
  const { and, eq } = await import("drizzle-orm");
  const { config, logger } = await import("@musubi/config");
  const { db, user, externalCalendars, syncReadWork, saveCaldavAccount, events } = await import("@musubi/db");
  const { encryptSecret } = await import("./crypto");
  config.security.federationAllowPrivateHosts = true;
  const { caldavAdapter } = await import("./adapters/caldav");
  const { initializeSyncEngine, syncUser } = await import("./engine");
  const { kickSyncWork, stopSyncWorkCoordinator } = await import("./work_coordinator");
  const { DavReadResponseError } = await import("./caldav_properties");
  const { ProviderReadUnavailableError } = await import("./errors");
  const { LASTING_READ_FAILURE_MS } = await import("./read_failure");

  const owner = `dav-passing-${randomUUID()}`;
  /** The home that the server knows, how many list requests are answered 404,
   * the status of the principal lookup and of the permissions, and whether the
   * home has a second calendar while no calendar lists its events. */
  const server = { origin: "", home: "/home-a/", missing: 0, emptyOldHome: false, principal: 207, privileges: 207, noListings: false };
  let calls: string[] = [], fixtureFailure: unknown;
  const collection = () => `${server.origin}/calendar/`;
  const row = (href: string, properties: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${properties}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const data = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:kept", "DTSTART:20261026T090000Z", "DTEND:20261026T100000Z", "SUMMARY:Kept event", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const fixture = createServer(async (req, res) => {
    try {
      assert.ok(["PROPFIND", "GET", "REPORT"].includes(req.method!), "No provider writes.");
      let body = ""; for await (const chunk of req) body += chunk;
      if (req.method === "GET") { res.writeHead(204).end(); return; }
      const href = server.origin + req.url;
      let rows: string;
      if (body.includes("current-user-principal")) {
        calls.push("principal");
        if (server.principal !== 207) { res.writeHead(server.principal).end(); return; }
        rows = row(href, "<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>");
      } else if (body.includes("calendar-home-set")) rows = row(href, `<c:calendar-home-set><d:href>${server.home}</d:href></c:calendar-home-set>`);
      else if (body.includes("current-user-privilege-set")) {
        if (server.privileges !== 207) { res.writeHead(server.privileges, { "retry-after": "120" }).end(); return; }
        rows = row(href, "<d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>");
      }
      else if (body.includes("supported-report-set")) rows = row(href, "<d:supported-report-set/>");
      else if (body.includes("calendar-multiget")) rows = row(`${collection()}event.ics`, `<d:getetag>"v1"</d:getetag><c:calendar-data><![CDATA[${data}]]></c:calendar-data>`);
      else if (body.includes("resourcetype") && req.url!.startsWith("/home-")) {
        calls.push(`list ${req.url}`);
        const old = req.url !== server.home;
        if (server.missing > 0 || (old && !server.emptyOldHome)) { if (!old) server.missing--; res.writeHead(404).end(); return; }
        rows = row(href, "<d:resourcetype><d:collection/></d:resourcetype>") + (old ? "" : [collection(), ...(server.noListings ? [`${server.origin}/second/`] : [])].map(url => row(url,
          '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Kept</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>')).join(""));
      } else if (server.noListings && ["/calendar/", "/second/"].includes(req.url!)) { calls.push(`events ${req.url}`); res.writeHead(404).end(); return; }
      else rows = row(href, '<d:getetag>"c"</d:getetag>') + row(`${collection()}event.ics`, '<d:getetag>"v1"</d:getetag>');
      res.writeHead(207, { "content-type": "application/xml" }).end(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows}</d:multistatus>`);
    } catch (error) { fixtureFailure = error; res.writeHead(500).end(); }
  });
  await new Promise<void>(resolve => fixture.listen(0, "127.0.0.1", resolve));
  server.origin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;

  type Log = { level: string; event: string; fields: Record<string, unknown> };
  let logs: Log[] = [], onLog: ((log: Log) => void) | undefined;
  const sinks = { info: logger.info, warn: logger.warn, error: logger.error }, realNow = Date.now;
  for (const level of ["info", "warn", "error"] as const)
    logger[level] = (event, fields) => { const log = { level, event, fields: fields ?? {} }; logs.push(log); onLog?.(log); };
  const failures = () => logs.filter(log => /^sync\.(work|account|provider)\.failed$/.test(log.event));

  await db.insert(user).values({ id: owner, name: "Passing failures fixture", email: `${owner}@example.test` });
  const account = await saveCaldavAccount(owner, server.origin, "fixture", encryptSecret("password"));
  assert.ok(account);
  const reset = () => { calls = []; logs = []; };
  const read = async () => { reset(); return caldavAdapter.fetchChanges(owner, account.id, collection(), null); };
  const kept = async () => {
    const [link] = await db.select().from(externalCalendars).where(and(eq(externalCalendars.userID, owner), eq(externalCalendars.externalCalendarID, collection())));
    const [event] = await db.select().from(events).where(eq(events.creatorID, owner));
    return { calendar: link?.calendarID, generation: link?.sourceGeneration, event: event?.id, title: event?.title, deletedAt: event?.deletedAt };
  };
  /** The pause after a failure is over, for the row and for the coordinator. */
  const pauseOver = async () => {
    stopSyncWorkCoordinator();
    await db.update(syncReadWork).set({ notBefore: new Date(0) }).where(eq(syncReadWork.userID, owner));
    initializeSyncEngine(["pull"]);
  };
  try {
    // 1. A remembered home that moved: one fresh discovery, and the read goes on.
    assert.equal((await read()).changes.length, 1);
    assert.deepEqual(calls, ["principal", "list /home-a/"]);
    for (const [home, emptyOldHome] of [["/home-b/", false], ["/home-c/", true]] as const) {
      const old = server.home;
      Object.assign(server, { home, emptyOldHome });
      assert.equal((await read()).changes.length, 1, "The calendar is read at its new home");
      assert.deepEqual(calls, [`list ${old}`, "principal", `list ${home}`]);
      assert.deepEqual(logs.filter(log => log.level !== "info"), [], "Nothing failed");
    }
    // 2. One 404 of a home that did not move is retried in the same read.
    server.missing = 1;
    assert.equal((await read()).changes.length, 1);
    assert.deepEqual(calls, ["list /home-c/", "principal", "list /home-c/"]);
    // 3. A 404 that stays ends the read after exactly one fresh discovery.
    server.missing = 2;
    await assert.rejects(read(), error => error instanceof DavReadResponseError && error.cause.httpStatus === 404 &&
      error.message === "The calendar server answered 404 when Musubi read the list of calendars.");
    assert.deepEqual(calls, ["list /home-c/", "principal", "list /home-c/"]);
    assert.equal(server.missing, 0);

    // 4. The same over whole syncs: data stays, one warning with the cause.
    initializeSyncEngine(["pull"]);
    await syncUser(owner);
    const before = await kept();
    assert.equal(before.title, "Kept event");
    const failedSync = async () => {
      await pauseOver(); reset();
      await syncUser(owner);
      assert.deepEqual(await kept(), before, "A failed read removes and changes nothing");
      return failures().map(log => [log.level, log.event]);
    };
    server.missing = Infinity;
    const passing = await failedSync();
    assert.deepEqual(passing, [["warn", "sync.work.failed"], ["warn", "sync.account.failed"]]);
    const work = failures()[0]!.fields;
    assert.equal(work.reason, "provider-http"); assert.equal(work.httpStatus, 404);
    assert.ok(failures()[1]!.fields.error instanceof DavReadResponseError);

    // 5. One that lasts is one error, with its cause, and not again with each retry.
    Date.now = () => realNow() + LASTING_READ_FAILURE_MS + 1000;
    assert.deepEqual(await failedSync(), [["warn", "sync.work.failed"], ["error", "sync.account.failed"]]);
    assert.deepEqual(await failedSync(), [["warn", "sync.work.failed"], ["warn", "sync.account.failed"]]);
    server.missing = 0;
    await pauseOver(); reset();
    await syncUser(owner);
    assert.deepEqual(failures(), []);
    assert.deepEqual(await kept(), before);

    // 6. Without a sync that waits for the read, its own record tells the lasting failure.
    const backgroundRead = async () => {
      await pauseOver(); reset();
      const recorded = new Promise<Log>(resolve => { onLog = log => { if (log.event === "sync.work.failed") resolve(log); }; });
      kickSyncWork();
      const log = await recorded; onLog = undefined;
      return [log.level, log.fields.reason, log.fields.httpStatus];
    };
    server.missing = Infinity;
    assert.deepEqual(await failedSync(), [["warn", "sync.work.failed"], ["warn", "sync.account.failed"]]);
    assert.deepEqual(await backgroundRead(), ["warn", "provider-http", 404]);
    Date.now = () => realNow() + 3 * LASTING_READ_FAILURE_MS;
    assert.deepEqual(await backgroundRead(), ["error", "provider-http", 404]);
    server.missing = 0;

    // 7. An outage while reading is a warning that names the read, not a write.
    for (const status of [408, 429, 503]) {
      server.principal = status;
      assert.deepEqual(await failedSync(), [["warn", "sync.work.failed"], ["warn", "sync.account.failed"]]);
      assert.equal(failures()[0]!.fields.httpStatus, status);
      const error = failures()[1]!.fields.error;
      assert.ok(error instanceof ProviderReadUnavailableError);
      assert.equal(error.message, `The calendar server answered ${status} when Musubi read the account address.`);
    }
    server.principal = 207;
    await pauseOver(); reset();
    await syncUser(owner);
    assert.deepEqual(failures(), []);
    assert.deepEqual(await kept(), before);

    // 8. The permissions of the calendar list are a read too, with the wait the server asked for.
    server.privileges = 503;
    await assert.rejects(caldavAdapter.listCalendars(owner, account.id), error => error instanceof ProviderReadUnavailableError &&
      error.providerStatus === 503 && error.retryAfterMs === 120_000 &&
      error.message === "The calendar server answered 503 when Musubi read the permissions of a calendar.");
    server.privileges = 207;

    // 9. Two calendars that fail in one sync are two records, each with its own cause.
    server.noListings = true;
    await failedSync();
    assert.deepEqual(new Set(calls), new Set(["principal", `list ${server.home}`, "events /calendar/", "events /second/"]));
    const records = failures().filter(log => log.event === "sync.account.failed");
    assert.equal(records.length, 2, "The second failed calendar is told as well");
    assert.equal(new Set(records.map(log => log.fields.error)).size, 2);
    for (const { fields } of records) {
      assert.equal(fields.accountId, account.id);
      assert.ok(fields.error instanceof DavReadResponseError && fields.error.cause.httpStatus === 404);
    }
    assert.equal(fixtureFailure, undefined);
  } finally {
    Date.now = realNow;
    Object.assign(logger, sinks);
    stopSyncWorkCoordinator();
    await db.delete(user).where(eq(user.id, owner));
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
  }
  console.log("CalDAV failures that pass: PASS");
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
