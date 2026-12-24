import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test");
  assert.ok(
    ["localhost", "127.0.0.1", "[::1]"].includes(
      new URL(process.env.DATABASE_URL!).hostname,
    ),
  );
  const { default: express } = await import("express");
  const { eq, and, sql } = await import("drizzle-orm");
  const { config } = await import("@musubi/config");
  const {
    db,
    user,
    memberTokens,
    caldavAccounts,
    externalCalendars,
    syncReadWork,
    requestSyncReadWork,
    getSyncReadWorkStatus,
    claimSyncReadWork,
    deferSyncReadWork,
    ackSyncReadWorkInTransaction,
    SyncReadWorkChanged,
    events,
  } = await import("@musubi/db");
  const previousPrivate = config.security.federationAllowPrivateHosts;
  config.security.federationAllowPrivateHosts = true;
  const { awaitReadGeneration, initializeSyncEngine, syncUser, SyncWorkDeferred } =
    await import("./engine");
  const { stopSyncWorkCoordinator, submitSyncWork } = await import("./work_coordinator");
  const { requestedDavHrefs } = await import("./caldav_properties");
  const { handlerConnectCaldav } = await import("../handlers/caldav");
  const { handlerSyncConnections } = await import("../handlers/connections");
  const { requireAuth } = await import("../middleware/require_auth");
  const { middlewareErrorHandler } =
    await import("../middleware/error_handler");
  const { issueMemberToken } = await import("../federation_tokens");
  const { CLIENT_VERSION_HEADER, PRODUCT_VERSION } =
    await import("@musubi/types");
  const owner = `dav-initial-${randomUUID()}`,
    token = issueMemberToken();
  let origin = "",
    invalidResource = false,
    unreadableListings = false,
    fixtureFailure: unknown;
  const nativeMethods: string[] = [];
  const batches: { calendar: number; size: number }[] = [];
  const expectedEvents = 213;
  const description = "<!DOCTYPE html><html>Preserved fixture notes</html>";
  const document = (rows: string) =>
    `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows}</d:multistatus>`;
  const row = (href: string, props: string) =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const fixture = createServer(async (req, res) => {
    try {
      nativeMethods.push(req.method!);
      assert.ok(
        ["GET", "PROPFIND", "REPORT"].includes(req.method!),
        "No native writes",
      );
      if (
        req.headers.authorization !==
        `Basic ${Buffer.from("fixture:password").toString("base64")}`
      ) {
        res.writeHead(401);
        res.end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.method === "GET") {
        assert.equal(req.url, "/.well-known/caldav");
        res.writeHead(204);
        res.end();
        return;
      }
      const href = origin + req.url,
        index = Number(/calendar-(\d+)/.exec(req.url!)?.[1] ?? 0);
      let rows: string;
      if (body.includes("current-user-principal"))
        rows = row(
          href,
          "<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>",
        );
      else if (body.includes("calendar-home-set"))
        rows = row(
          href,
          "<c:calendar-home-set><d:href>/home/</d:href></c:calendar-home-set>",
        );
      else if (body.includes("current-user-privilege-set"))
        rows = row(
          href,
          "<d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>",
        );
      else if (body.includes("supported-report-set"))
        rows = row(href, "<d:supported-report-set/>");
      else if (body.includes("calendar-multiget")) {
        const hrefs = requestedDavHrefs(body);
        batches.push({ calendar: index, size: hrefs.length });
        rows = hrefs
          .map((resource) => {
            const object = /event-(\d+)\.ics/.exec(resource)?.[1];
            assert.ok(object);
            const data = [
              "BEGIN:VCALENDAR",
              "VERSION:2.0",
              "BEGIN:VEVENT",
              `UID:event-${index}-${object}`,
              "DTSTART:20261101T090000Z",
              "DTEND:20261101T100000Z",
              `SUMMARY:${invalidResource && index === 0 ? "Uncommitted" : "Calendar"} ${index}`,
              `DESCRIPTION:${description}`,
              "END:VEVENT",
              "END:VCALENDAR",
              "",
            ].join("\r\n");
            return row(
              new URL(resource, origin).href,
              `<d:getetag>"event-${index}"</d:getetag><c:calendar-data><![CDATA[${data}]]></c:calendar-data>`,
            );
          })
          .join("");
        if (
          invalidResource &&
          index === 0 &&
          hrefs.some((resource) => resource.endsWith("event-200.ics"))
        ) {
          res.writeHead(207, { "content-type": "application/xml" });
          res.end("<!DOCTYPE d:multistatus>" + document(rows));
          return;
        }
      } else if (body.includes("resourcetype")) {
        rows =
          row(href, "<d:resourcetype><d:collection/></d:resourcetype>") +
          (req.url === "/home/"
            ? Array.from({ length: 9 }, (_, n) =>
                row(
                  `${origin}/home/calendar-${n}/`,
                  `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Calendar ${n}</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>`,
                ),
              ).join("")
            : "");
      } else if (unreadableListings) {
        // The same document behind a DOCTYPE, which the guarded reader refuses.
        res.writeHead(207, { "content-type": "application/xml" });
        res.end("<!DOCTYPE d:multistatus>" + document(row(href, '<d:getetag>"collection"</d:getetag>')));
        return;
      } else
        rows =
          row(href, '<d:getetag>"collection"</d:getetag>') +
          Array.from({ length: index === 0 ? 205 : 1 }, (_, object) =>
            row(
              href + `event-${object}.ics`,
              `<d:getetag>"event-${index}-${object}"</d:getetag>`,
            ),
          ).join("");
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(document(rows));
    } catch (error) {
      fixtureFailure = error;
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
  const app = express();
  app.use(express.json());
  app.post(
    "/api/v1/users/connections/caldav",
    requireAuth,
    handlerConnectCaldav,
  );
  app.post(
    "/api/v1/users/connections/sync",
    requireAuth,
    handlerSyncConnections,
  );
  app.use(middlewareErrorHandler);
  const api = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => api.once("listening", resolve));
  const apiOrigin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  const connect = (password = "password", authenticated = true) =>
    fetch(`${apiOrigin}/api/v1/users/connections/caldav`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [CLIENT_VERSION_HEADER]: PRODUCT_VERSION,
        ...(authenticated ? { authorization: `Bearer ${token.raw}` } : {}),
      },
      body: JSON.stringify({
        serverUrl: origin,
        username: "fixture",
        password,
      }),
      signal: AbortSignal.timeout(45_000),
    });
  await db.insert(user).values({
    id: owner,
    name: "Owned initial sync fixture",
    email: `${owner}@federated.invalid`,
    isExternal: true,
  });
  await db
    .insert(memberTokens)
    .values({ userID: owner, tokenHash: token.tokenHash });
  initializeSyncEngine(["pull"]);
  try {
    assert.equal((await connect("password", false)).status, 401);
    assert.equal(nativeMethods.length, 0);
    const wrong = await connect("wrong-password");
    assert.equal(wrong.status, 400);
    const wrongBody = (await wrong.json()) as Record<string, unknown>;
    assert.match(String(wrongBody.error), /^Could not connect to CalDAV server/);
    assert.equal("connectedAccount" in wrongBody, false, "Wrong credentials connect nothing");
    assert.equal(
      (
        await db
          .select()
          .from(caldavAccounts)
          .where(eq(caldavAccounts.userID, owner))
      ).length,
      0,
    );
    const first = await connect();
    assert.equal(first.status, 200, await first.text());
    const sources = await db
      .select()
      .from(externalCalendars)
      .where(eq(externalCalendars.userID, owner));
    assert.equal(sources.length, 9);
    const imported = await db
      .select()
      .from(events)
      .where(eq(events.creatorID, owner));
    assert.equal(imported.length, expectedEvents);
    assert.deepEqual(
      batches.filter((item) => item.calendar === 0).map((item) => item.size),
      [100, 100, 5],
    );
    assert.ok(imported.every((event) => event.description === description));
    const work = await db
      .select()
      .from(syncReadWork)
      .where(eq(syncReadWork.userID, owner));
    assert.equal(work.length, 10);
    for (const item of work) {
      assert.equal(item.requestedGeneration, item.completedGeneration);
      assert.equal(item.claimToken, null);
      assert.equal(item.leaseUntil, null);
    }
    const discovery = work.find((item) => item.stream === "discovery")!;
    const retryAt = new Date(Date.now() + 600_000);
    await db
      .update(syncReadWork)
      .set({ notBefore: retryAt, lastDeferralKind: "budget" })
      .where(eq(syncReadWork.id, discovery.id));
    const pending = await connect();
    assert.equal(pending.status, 202);
    assert.deepEqual(await pending.json(), {
      status: "pending",
      retryAt: retryAt.toISOString(),
    });
    const [waiting] = await db
      .select()
      .from(syncReadWork)
      .where(eq(syncReadWork.id, discovery.id));
    assert.equal(waiting!.completedGeneration, discovery.completedGeneration);
    assert.ok(
      waiting!.requestedGeneration > waiting!.completedGeneration,
      "202 is never a successful ACK",
    );
    assert.equal(
      (await db.select().from(events).where(eq(events.creatorID, owner)))
        .length,
      expectedEvents,
    );

    await db
      .update(syncReadWork)
      .set({ notBefore: sql`clock_timestamp()-interval '1 millisecond'` })
      .where(eq(syncReadWork.id, discovery.id));
    stopSyncWorkCoordinator();
    initializeSyncEngine(["pull"]);
    invalidResource = true;
    const failed = await connect();
    assert.equal(
      failed.status,
      400,
      "Real native rejection must not become pending or success",
    );
    const accounts = await db
      .select()
      .from(caldavAccounts)
      .where(eq(caldavAccounts.userID, owner));
    assert.equal(accounts.length, 1, "Connecting again keeps one account");
    const accountId = accounts[0]!.id;
    // Older clients show `error` as before; newer ones read the account.
    const failedBody = (await failed.json()) as Record<string, unknown>;
    assert.match(
      String(failedBody.error),
      /^Credentials were accepted, but the initial calendar sync failed\./,
    );
    assert.deepEqual(failedBody.connectedAccount, {
      id: accountId,
      readCalendars: 8,
      unreadCalendars: [{ name: "Calendar 0", reason: "Musubi could not read it." }],
    });
    const brokenSource = sources.find((item) =>
      item.externalCalendarID.endsWith("calendar-0/"),
    )!;
    const [broken] = await db
      .select()
      .from(syncReadWork)
      .where(
        and(
          eq(syncReadWork.userID, owner),
          eq(syncReadWork.sourceID, brokenSource.id),
        ),
      );
    assert.ok(broken!.requestedGeneration > broken!.completedGeneration);
    assert.equal(broken!.lastDeferralKind, "failure");
    assert.equal(
      (await db.select().from(events).where(eq(events.creatorID, owner)))
        .length,
      expectedEvents,
      "No partial response sweep",
    );
    assert.ok(
      (await db.select().from(events).where(eq(events.creatorID, owner))).every(
        (event) => !event.title.startsWith("Uncommitted"),
      ),
      "Earlier batches cannot apply before the final batch succeeds",
    );

    // A failure from before the request says nothing about the request: the
    // person's request reads the calendar again, past the pause after that
    // failure, and answers with what this read found.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const readsBefore = batches.filter((item) => item.calendar === 0).length;
    const afterFailure = await connect();
    assert.equal(
      afterFailure.status,
      400,
      "An older failure is not the result of a new request",
    );
    assert.ok(
      batches.filter((item) => item.calendar === 0).length > readsBefore,
      "The calendar was read again",
    );

    // No background family runs here, so this order is exact: the read fails
    // for another caller, and only then do the two requests ask for its result.
    stopSyncWorkCoordinator();
    initializeSyncEngine([]);
    await db
      .update(syncReadWork)
      .set({ notBefore: sql`clock_timestamp()-interval '1 millisecond'` })
      .where(eq(syncReadWork.id, broken!.id));
    const { binding } = (await getSyncReadWorkStatus(broken!.id))!;
    const earlier = await requestSyncReadWork(binding);
    const covered = await requestSyncReadWork(binding);
    const readError = await submitSyncWork({
      family: "pull",
      id: broken!.id,
    }).then(
      () => assert.fail("The broken calendar must fail"),
      (error: unknown) => error,
    );
    for (const request of [earlier, covered])
      await assert.rejects(
        awaitReadGeneration(request),
        (error) => error === readError,
        "A failed read is the result of every request it covered",
      );
    await assert.rejects(
      awaitReadGeneration(await requestSyncReadWork(binding)),
      SyncWorkDeferred,
      "A request made after the failure is still waiting",
    );

    // From here the stored failure still covers both requests. The test plays
    // another API process, which shares the database but not the memory.
    const makeDue = () =>
      db
        .update(syncReadWork)
        .set({ notBefore: sql`clock_timestamp()-interval '1 millisecond'` })
        .where(eq(syncReadWork.id, broken!.id));
    const claimElsewhere = async () => {
      await makeDue();
      const claim = await claimSyncReadWork(broken!.id);
      assert.ok(claim.kind === "claimed");
      return claim.capture;
    };
    const failElsewhere = async () =>
      assert.ok(
        await deferSyncReadWork(await claimElsewhere(), Date.now() + 15_000),
      );
    const staysPending = (message: string) =>
      assert.rejects(awaitReadGeneration(covered), SyncWorkDeferred, message);

    const retry = await claimElsewhere();
    await staysPending("A running retry has replaced the failure");
    assert.ok(
      await deferSyncReadWork(retry, Date.now() + 15_000, { reason: "budget" }),
    );
    await staysPending("A retry waiting for budget has not failed");

    // The same row under another binding fails: not the failure stored here.
    await requestSyncReadWork({ ...binding, policyFingerprint: "rebound" });
    await failElsewhere();
    await staysPending("A failure under another binding is not the result");

    // Back under the first binding the row gets a new token as well, so store
    // a fresh failure before another process succeeds and then fails.
    const beforeSuccess = await requestSyncReadWork(binding);
    await makeDue();
    stopSyncWorkCoordinator();
    initializeSyncEngine([]);
    await assert.rejects(
      awaitReadGeneration(beforeSuccess),
      (error) => !(error instanceof SyncWorkDeferred),
      "The fresh failure is the result until a read succeeds",
    );
    const success = await claimElsewhere();
    await db.transaction((tx) => ackSyncReadWorkInTransaction(tx, success));
    await requestSyncReadWork(binding);
    await failElsewhere();
    await assert.rejects(
      awaitReadGeneration(beforeSuccess),
      SyncWorkDeferred,
      "A failure older than the last success is not the result",
    );

    // The repaired calendar is read here and settles the request.
    invalidResource = false;
    await makeDue();
    stopSyncWorkCoordinator();
    initializeSyncEngine([]);
    const repaired = await requestSyncReadWork(binding);
    const receipt = await awaitReadGeneration(repaired);
    assert.ok(
      BigInt(receipt.generation) >= BigInt(repaired.requestedGeneration),
    );

    // Read access is lost exactly between the claim and the read: the trigger
    // commits the new role together with the claim.
    const losing = await requestSyncReadWork(binding);
    const claimed =
      "old.claim_token is null and new.claim_token is not null";
    const requested = "new.requested_generation > old.requested_generation";
    const changing = async (
      change: string,
      run: () => Promise<void>,
      moment = claimed,
    ) => {
      await db.execute(
        sql.raw(`create function lose_read_access() returns trigger language plpgsql as $$
          begin
            update external_calendars set ${change} where id = new.source_id;
            return null;
          end $$`),
      );
      await db.execute(
        sql.raw(`create trigger lose_read_access after update on sync_read_work for each row
          when (new.id = '${broken!.id}' and ${moment})
          execute function lose_read_access()`),
      );
      try {
        await run();
      } finally {
        await db.execute(sql.raw("drop function lose_read_access() cascade"));
      }
    };
    const loseRead = "provider_access_role = 'caldav:read=no;freebusy=yes'";
    await changing(loseRead, () =>
      assert.rejects(
        awaitReadGeneration(losing),
        SyncReadWorkChanged,
        "Lost read access is an error, never a pending read",
      ),
    );
    assert.equal(
      (await getSyncReadWorkStatus(broken!.id))!.retiredAt,
      null,
      "The read had claimed the row before access was lost",
    );
    await makeDue();
    stopSyncWorkCoordinator();
    initializeSyncEngine([]);
    await assert.rejects(
      awaitReadGeneration(losing),
      SyncReadWorkChanged,
      "The next claim keeps the same error",
    );
    assert.ok(
      (await getSyncReadWorkStatus(broken!.id))!.retiredAt,
      "The next claim retires the row, so nothing reads it again",
    );

    // A person who connects or refreshes is told which calendar was lost. All
    // others are read, also the ones after it. A scheduled sync just goes on.
    const others = async () =>
      (
        await db
          .select()
          .from(syncReadWork)
          .where(eq(syncReadWork.userID, owner))
      ).filter((item) => item.stream !== "discovery" && item.id !== broken!.id);
    const refresh = () =>
      fetch(`${apiOrigin}/api/v1/users/connections/sync`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CLIENT_VERSION_HEADER]: PRODUCT_VERSION,
          authorization: `Bearer ${token.raw}`,
        },
        body: "{}",
        signal: AbortSignal.timeout(45_000),
      });
    const passesOver = async (
      change: string,
      sync: () => Promise<void>,
      moment = claimed,
    ) => {
      const before = new Map(
        (await others()).map((item) => [item.id, item.completedGeneration]),
      );
      await makeDue();
      stopSyncWorkCoordinator();
      initializeSyncEngine([]);
      await changing(change, sync, moment);
      const after = await others();
      assert.equal(after.length, 8);
      for (const item of after) {
        assert.equal(item.completedGeneration, item.requestedGeneration);
        assert.ok(item.completedGeneration > before.get(item.id)!);
      }
    };
    const answers = (request: () => Promise<Response>, error: string, connectedAccount?: unknown) => async () => {
      const response = await request();
      assert.equal(response.status, 400);
      const body = (await response.json()) as { error: string; connectedAccount?: unknown };
      assert.equal(body.error, error);
      assert.deepEqual(body.connectedAccount, connectedAccount);
    };
    const lostCalendar0 = {
      id: accountId,
      readCalendars: 8,
      unreadCalendars: [{ name: "Calendar 0", reason: "Musubi is not allowed to read it." }],
    };
    const lostNotice =
      "Musubi can no longer read the calendar “Calendar 0”. Your other calendars are connected. Check the sharing settings at your calendar provider.";
    // Only a connect answers with the account; a refresh has one already.
    const tellsThePerson = (request: () => Promise<Response>, connectedAccount?: unknown) =>
      answers(request, lostNotice, connectedAccount);
    await passesOver(loseRead, tellsThePerson(() => connect(), lostCalendar0));
    await passesOver(loseRead, tellsThePerson(refresh));
    await passesOver(loseRead, async () => {
      await syncUser(owner);
    });
    // The source changed after the read was requested, so the claim retires the
    // row. The calendar can still be read, so nobody is told that it is lost.
    await passesOver(
      "source_generation = source_generation + 1",
      answers(
        () => connect(),
        "Credentials were accepted, but the initial calendar sync failed. Please try again.",
        {
          id: accountId,
          readCalendars: 8,
          unreadCalendars: [{ name: "Calendar 0", reason: "It changed while it was being read." }],
        },
      ),
      requested,
    );
    await passesOver(
      "disabled = true, calendar_id = null",
      tellsThePerson(() => connect(), lostCalendar0),
    );

    // No calendar can be read: the account is still the one connected.
    stopSyncWorkCoordinator();
    initializeSyncEngine([]);
    unreadableListings = true;
    const none = await connect();
    unreadableListings = false;
    assert.equal(none.status, 400);
    const noneBody = (await none.json()) as {
      error: string;
      connectedAccount: { id: string; readCalendars: number; unreadCalendars: { name: string; reason: string }[] };
    };
    assert.match(noneBody.error, /^Credentials were accepted/);
    assert.equal(noneBody.connectedAccount.id, accountId);
    assert.equal(noneBody.connectedAccount.readCalendars, 0);
    assert.deepEqual(
      noneBody.connectedAccount.unreadCalendars.map((calendar) => calendar.name).sort(),
      Array.from({ length: 9 }, (_, n) => `Calendar ${n}`).filter((name) => name !== "Calendar 0"),
    );
    assert.ok(noneBody.connectedAccount.unreadCalendars.every((calendar) => calendar.reason === "Musubi could not read it."));
    assert.ok(!JSON.stringify(noneBody.connectedAccount).includes(origin), "No server address in the answer");
    assert.equal(
      (await db.select().from(caldavAccounts).where(eq(caldavAccounts.userID, owner))).length,
      1,
    );
    assert.equal(fixtureFailure, undefined);
    console.log(
      JSON.stringify({
        boundary: "authenticated-http-postgres-real-engine-loopback-dav",
        collections: 9,
        events: expectedEvents,
        multigetBatchSizes: [100, 100, 5],
        lateBatchFailure: true,
        initialStatus: 200,
        allTenWorkRowsAcknowledged: true,
        pendingStatus: 202,
        nativeFailureStatus: 400,
        olderFailureStatus: 400,
        failureReadByAnother: true,
        replacedFailuresStayPending: true,
        lostReadAccessIsTyped: true,
        lostCalendarIsPassedOverAndNamed: true,
        preservedNotes: true,
        providerWrites: false,
      }),
    );
  } finally {
    stopSyncWorkCoordinator();
    config.security.federationAllowPrivateHosts = previousPrivate;
    await db.delete(user).where(eq(user.id, owner));
    fixture.closeAllConnections();
    api.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => fixture.close(() => resolve())),
      new Promise<void>((resolve) => api.close(() => resolve())),
    ]);
  }
}
main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
