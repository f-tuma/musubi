import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

// "Try again" after a CalDAV connect that could not read every calendar: the
// sync of that one account, asked by the person, over real handlers, engine,
// Postgres and a loopback CalDAV server.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL!).hostname));
  const { default: express } = await import("express");
  const { and, eq, isNull } = await import("drizzle-orm");
  const { config } = await import("@musubi/config");
  const { db, user, memberTokens, caldavAccounts, externalCalendars, syncReadWork, providerBudgetCooldowns, providerBudgetScopeKey, removeExternalAccountData } = await import("@musubi/db");
  config.security.federationAllowPrivateHosts = true;
  const { initializeSyncEngine, syncUser } = await import("./engine");
  const { stopSyncWorkCoordinator } = await import("./work_coordinator");
  const { bootstrapProviderBudget, stopProviderBudget } = await import("./provider_budget");
  const { handlerConnectCaldav } = await import("../handlers/caldav");
  const { handlerSyncConnections } = await import("../handlers/connections");
  const { requireAuth } = await import("../middleware/require_auth");
  const { middlewareErrorHandler } = await import("../middleware/error_handler");
  const { issueMemberToken } = await import("../federation_tokens");
  const { CLIENT_VERSION_HEADER, PRODUCT_VERSION } = await import("@musubi/types");

  const owner = `dav-try-again-${randomUUID()}`, token = issueMemberToken();
  const reasonOf = {
    credentials: "The server did not accept the password for it.",
    timeout: "The server did not answer in time. Try again later.",
    busy: "The server asked Musubi to wait. Try again later.",
    unavailable: "The server is unavailable. Try again later.",
  };
  const state = { origin: "", password: "password", status: 0, retryAfter: "", broken: false, noRead: false, noReadOne: false, listings: 0, slowMs: 0, requests: [0, 0] };
  let fixtureFailure: unknown;
  const document = (rows: string) => `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows}</d:multistatus>`;
  const row = (href: string, props: string) =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const fixture = createServer(async (req, res) => {
    try {
      assert.ok(["GET", "PROPFIND", "REPORT"].includes(req.method!), "No native writes");
      if (req.headers.authorization !== `Basic ${Buffer.from(`fixture:${state.password}`).toString("base64")}`) {
        res.writeHead(401).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.method === "GET") {
        res.writeHead(204).end();
        return;
      }
      const href = state.origin + req.url, index = Number(/calendar-(\d+)/.exec(req.url!)?.[1] ?? -1);
      if (index >= 0) state.requests[index]!++;
      let rows: string;
      if (body.includes("current-user-principal"))
        rows = row(href, "<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>");
      else if (body.includes("calendar-home-set"))
        rows = row(href, "<c:calendar-home-set><d:href>/home/</d:href></c:calendar-home-set>");
      else if (body.includes("current-user-privilege-set"))
        rows = row(href, `<d:current-user-privilege-set>${(index === 0 && state.noRead) || (index === 1 && state.noReadOne) ? "" : "<d:privilege><d:read/></d:privilege>"}<d:privilege><d:write/></d:privilege></d:current-user-privilege-set>`);
      else if (body.includes("supported-report-set")) rows = row(href, "<d:supported-report-set/>");
      else if (body.includes("calendar-multiget")) {
        const data = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", `UID:event-${index}`, "DTSTART:20261101T090000Z",
          "DTEND:20261101T100000Z", `SUMMARY:Calendar ${index}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
        rows = row(`${href}event.ics`, `<d:getetag>"event-${index}"</d:getetag><c:calendar-data><![CDATA[${data}]]></c:calendar-data>`);
      } else if (body.includes("resourcetype"))
        rows = row(href, "<d:resourcetype><d:collection/></d:resourcetype>") + (req.url === "/home/"
          ? [0, 1].map((n) => row(`${state.origin}/home/calendar-${n}/`,
            `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Calendar ${n}</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>`)).join("")
          : "");
      else {
        if (index === 0) state.listings++;
        if (state.slowMs) await new Promise((resolve) => setTimeout(resolve, state.slowMs));
        if (index === 0 && state.status) {
          // A dropped connection, or an HTTP status without a body.
          if (state.status === -1) req.socket.destroy();
          else res.writeHead(state.status, state.retryAfter ? { "retry-after": state.retryAfter } : {}).end();
          return;
        }
        if (index === 0 && state.broken) {
          // The guarded reader refuses a DOCTYPE: the read of this calendar fails.
          res.writeHead(207, { "content-type": "application/xml" }).end("<!DOCTYPE d:multistatus>" + document(row(href, '<d:getetag>"c"</d:getetag>')));
          return;
        }
        rows = row(href, '<d:getetag>"collection"</d:getetag>') + row(`${href}event.ics`, `<d:getetag>"event-${index}"</d:getetag>`);
      }
      res.writeHead(207, { "content-type": "application/xml" }).end(document(rows));
    } catch (error) {
      fixtureFailure = error;
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  state.origin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
  const app = express();
  app.use(express.json());
  app.post("/api/v1/users/connections/caldav", requireAuth, handlerConnectCaldav);
  app.post("/api/v1/users/connections/sync", requireAuth, handlerSyncConnections);
  app.use(middlewareErrorHandler);
  const api = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => api.once("listening", resolve));
  const apiOrigin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${apiOrigin}/api/v1/users/connections/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", [CLIENT_VERSION_HEADER]: PRODUCT_VERSION, authorization: `Bearer ${token.raw}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    const json = response.headers.get("content-type")?.includes("json");
    return { status: response.status, body: (json ? await response.json() : {}) as Record<string, unknown> };
  };
  const connect = () => post("caldav", { serverUrl: state.origin, username: "fixture", password: "password" });
  await db.insert(user).values({ id: owner, name: "Try again fixture", email: `${owner}@federated.invalid`, isExternal: true });
  await db.insert(memberTokens).values({ userID: owner, tokenHash: token.tokenHash });
  initializeSyncEngine(["pull"]);
  try {
    // 1. A calendar that failed: once the server is repaired, Try again reads
    // it at once, although the failure is only a moment old.
    state.broken = true;
    const failed = await connect();
    assert.equal(failed.status, 400);
    const [account] = await db.select().from(caldavAccounts).where(eq(caldavAccounts.userID, owner));
    assert.deepEqual(failed.body.connectedAccount, {
      id: account!.id, readCalendars: 1, unreadCalendars: [{ name: "Calendar 0", code: "failed", reason: "Musubi could not read it." }],
    });
    let accountId = account!.id;
    const tryAgain = () => post("sync", { provider: "caldav", accountId });
    // The scheduled sync keeps the pause after a failure: it does not read the
    // calendar again right away.
    const listingsBefore = state.listings;
    await syncUser(owner);
    assert.equal(state.listings, listingsBefore, "A scheduled sync waits after a failure");
    // Presses while the calendar is still broken each answer with a real read
    // that failed, not with "try again in a second" after the read before.
    for (const press of [1, 2, 3]) {
      const listings = state.listings;
      const broken = await tryAgain();
      assert.equal(broken.status, 400, `press ${press}`);
      assert.equal(broken.body.error, "Connected, but the calendar sync failed. Please retry.", `press ${press}`);
      assert.ok(state.listings > listings, `press ${press} read the calendars`);
    }
    // A press that overlaps a read that then fails waits for a read of its
    // own, instead of the pause that failure set.
    state.slowMs = 600;
    const listingsBeforeOverlap = state.listings;
    const first = tryAgain();
    while (state.listings === listingsBeforeOverlap) await new Promise((resolve) => setTimeout(resolve, 10));
    const overlapping = await tryAgain();
    assert.equal((await first).status, 400);
    assert.equal(overlapping.status, 400);
    assert.equal(overlapping.body.error, "Connected, but the calendar sync failed. Please retry.", "overlapping press");
    state.slowMs = 0;
    state.broken = false;
    // Each failed calendar is told by the class of its answer.
    for (const [status, code] of [[401, "credentials"], [408, "timeout"], [429, "busy"], [500, "unavailable"], [503, "unavailable"], [-1, "unavailable"]] as const) {
      state.status = status;
      const answer = await tryAgain();
      assert.equal(answer.status, 400, `${status}`);
      assert.deepEqual((answer.body.connectedAccount as { unreadCalendars: unknown[] }).unreadCalendars,
        [{ name: "Calendar 0", code, reason: reasonOf[code] }], `${status}`);
    }
    // A calendar that answers 429 with Retry-After is not asked again before
    // that time, by any press or by the scheduled sync; each press says when.
    state.status = 429;
    state.retryAfter = "120";
    const listingsBeforeWait = state.listings;
    for (const press of [1, 2, 3]) {
      const answer = await tryAgain();
      assert.equal(answer.status, 400, `press ${press}`);
      assert.equal(answer.body.error, "Musubi cannot read the calendars right now. Try again in 2 minutes.", `press ${press}`);
    }
    await syncUser(owner);
    assert.equal(state.listings, listingsBeforeWait + 1, "Asked once in the provider's wait");
    // A wait asked for a year holds for the 24-hour limit.
    await db.update(syncReadWork).set({ notBefore: new Date() }).where(eq(syncReadWork.accountID, account!.id));
    stopSyncWorkCoordinator();
    initializeSyncEngine(["pull"]);
    state.retryAfter = String(365 * 86_400);
    assert.equal((await tryAgain()).body.error, "Musubi cannot read the calendars right now. Try again in 24 hours.");
    state.status = 0;
    state.retryAfter = "";
    // The wait is over (the coordinator keeps its own copy of it).
    await db.update(syncReadWork).set({ notBefore: new Date() }).where(eq(syncReadWork.accountID, account!.id));
    stopSyncWorkCoordinator();
    initializeSyncEngine(["pull"]);
    // Refused credentials, or a server failing before any calendar, name no calendar.
    state.password = "changed";
    const refused = await tryAgain();
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, "Connected, but the calendar sync failed. Please retry.");
    assert.equal(refused.body.connectedAccount, undefined, JSON.stringify(refused.body));
    state.password = "password";
    const repaired = await tryAgain();
    assert.equal(repaired.status, 200, JSON.stringify(repaired.body));
    // Connecting again in that pause reads as well, instead of answering 202.
    state.broken = true;
    assert.equal((await connect()).status, 400);
    state.broken = false;
    const again = await connect();
    assert.equal(again.status, 200, JSON.stringify(again.body));

    // 2. A calendar that may no longer be read is passed over by discovery.
    // Try again does not answer success while it cannot be read.
    state.noRead = true;
    const forbidden =
      "Musubi can no longer read the calendar “Calendar 0”. Your other calendars are connected. Check the sharing settings at your calendar provider.";
    for (const attempt of [1, 2]) {
      const answer = await tryAgain();
      assert.equal(answer.status, 400, `attempt ${attempt}`);
      assert.equal(answer.body.error, forbidden);
    }
    // Connecting again succeeds, as before, and names it with the account.
    const notAllowed = { id: account!.id, readCalendars: 1, unreadCalendars: [{ name: "Calendar 0", code: "not_allowed", reason: "Musubi is not allowed to read it." }] };
    const reconnected = await connect();
    assert.equal(reconnected.status, 200);
    assert.deepEqual(reconnected.body, { connectedAccount: notAllowed });
    // A refresh of every account goes on as before.
    assert.equal((await post("sync", {})).status, 200);
    // So does a first connect: the account was never read in full.
    await removeExternalAccountData("caldav", owner, account!.id);
    const firstConnect = await connect();
    const [fresh] = await db.select().from(caldavAccounts).where(eq(caldavAccounts.userID, owner));
    assert.equal(firstConnect.status, 200);
    assert.deepEqual(firstConnect.body, { connectedAccount: { ...notAllowed, id: fresh!.id } });
    accountId = fresh!.id;
    state.noRead = false;
    assert.equal((await tryAgain()).status, 200, "Readable again");

    // 3. One calendar failed and another may not be read: Try again names
    // each on its own, whichever is repaired first.
    const failedOne = { name: "Calendar 0", code: "failed", reason: "Musubi could not read it." };
    const notAllowedOne = { name: "Calendar 1", code: "not_allowed", reason: "Musubi is not allowed to read it." };
    const failedText = "Connected, but the calendar sync failed. Please retry.";
    const lostText = "Musubi can no longer read the calendar “Calendar 1”. Your other calendars are connected. Check the sharing settings at your calendar provider.";
    for (const order of ["failed first", "not allowed first"]) {
      state.broken = true;
      state.noReadOne = true;
      const both = await tryAgain();
      assert.equal(both.status, 400, order);
      assert.equal(both.body.error, failedText, order);
      assert.deepEqual(both.body.connectedAccount, { id: accountId, readCalendars: 0, unreadCalendars: [notAllowedOne, failedOne] }, order);
      if (order === "failed first") {
        state.broken = false;
        const left = await tryAgain();
        assert.equal(left.status, 400, order);
        assert.equal(left.body.error, lostText, order);
        assert.deepEqual(left.body.connectedAccount, { id: accountId, readCalendars: 1, unreadCalendars: [notAllowedOne] }, order);
        state.noReadOne = false;
      } else {
        state.noReadOne = false;
        const left = await tryAgain();
        assert.equal(left.status, 400, order);
        assert.equal(left.body.error, failedText, order);
        assert.deepEqual(left.body.connectedAccount, { id: accountId, readCalendars: 1, unreadCalendars: [failedOne] }, order);
        state.broken = false;
      }
      const none = await tryAgain();
      assert.equal(none.status, 200, `${order}: ${JSON.stringify(none.body)}`);
      assert.deepEqual(none.body, {}, order);
    }
    // A refresh of every account keeps the plain answer.
    state.broken = true;
    const all = await post("sync", {});
    assert.equal(all.status, 400);
    assert.equal(all.body.connectedAccount, undefined);
    state.broken = false;
    assert.equal((await tryAgain()).status, 200);

    // 4. A provider that asked Musubi to wait is not asked again: the person
    // is told when to try.
    const [discovery] = await db.select().from(syncReadWork)
      .where(and(eq(syncReadWork.userID, owner), eq(syncReadWork.accountID, accountId), eq(syncReadWork.stream, "discovery"), isNull(syncReadWork.sourceID)));
    // A provider wait shorter than the hold is told too, not waited out.
    await db.update(syncReadWork).set({ notBefore: new Date(Date.now() + 800), lastDeferralKind: "budget" })
      .where(eq(syncReadWork.id, discovery!.id));
    const listingsBeforeShortWait = state.listings;
    const shortWait = await tryAgain();
    assert.equal(shortWait.status, 400);
    assert.equal(shortWait.body.error, "Musubi cannot read the calendars right now. Try again in 1 second.");
    assert.equal(state.listings, listingsBeforeShortWait, "No read in a provider wait");
    await db.update(syncReadWork).set({ notBefore: new Date(Date.now() + 10 * 60_000), lastDeferralKind: "budget" })
      .where(eq(syncReadWork.id, discovery!.id));
    const waiting = await tryAgain();
    assert.equal(waiting.status, 400);
    assert.equal(waiting.body.error, "Musubi cannot read the calendars right now. Try again in 10 minutes.");
    assert.equal((await connect()).status, 202, "A connect in that wait stays pending");

    // 5. With the provider budget on, a calendar answering 429 holds the whole
    // account: its other calendars are not asked either. A wait asked for a
    // year holds for the 24-hour limit.
    await db.update(syncReadWork).set({ notBefore: new Date(), lastDeferralKind: null }).where(eq(syncReadWork.accountID, accountId));
    stopSyncWorkCoordinator();
    await bootstrapProviderBudget();
    initializeSyncEngine(["pull"]);
    state.status = 429;
    state.retryAfter = String(365 * 86_400);
    const asked = [...state.requests];
    for (const press of [1, 2, 3]) {
      const answer = await tryAgain();
      assert.equal(answer.status, 400, `press ${press}`);
      assert.equal(answer.body.error, "Musubi cannot read the calendars right now. Try again in 24 hours.", `press ${press}`);
      if (press === 1) {
        assert.ok(state.requests[0]! > asked[0]!, "Calendar 0 was asked");
        asked.splice(0, 2, ...state.requests);
      }
    }
    await syncUser(owner);
    assert.deepEqual(state.requests, asked, "No calendar of the account is asked in the wait");
    state.status = 0;
    state.retryAfter = "";
    await db.delete(providerBudgetCooldowns).where(eq(providerBudgetCooldowns.scopeKey,
      providerBudgetScopeKey(config.api.providerBudgetNamespace, { dimension: "account", provider: "caldav", physicalAccountRowID: accountId })));

    assert.equal((await db.select().from(externalCalendars).where(eq(externalCalendars.userID, owner))).length, 2);
    assert.equal(fixtureFailure, undefined);
    console.log(JSON.stringify({ boundary: "authenticated-http-postgres-real-engine-loopback-dav",
      tryAgainPassesFailurePause: true, scheduledSyncKeepsPause: true, unreadableCalendarIsNamed: true, providerWaitIsTold: true, providerWaitHoldsAccount: true }));
  } finally {
    stopSyncWorkCoordinator();
    stopProviderBudget();
    api.close();
    fixture.close();
    await db.delete(user).where(eq(user.id, owner));
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
