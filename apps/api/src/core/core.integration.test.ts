// The core beside the app: a real musubi-syncd with fake providers and a real
// PostgreSQL. The people, their accounts and the calendar server are made up.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { ADMIN_KEY, startCoreNode } from "./core_node.fixture";
import { createMusubi } from "@musubi/syncd-client";
import type { CoreChange } from "./feed";

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Refusing to run outside a test database");
  const node = await startCoreNode();
  const { door } = node;
  Object.assign(process.env, { SYNCD_URL: node.url, SYNCD_ADMIN_KEY: ADMIN_KEY, CALDAV_ENC_KEY: "ab".repeat(32) });
  // Loaded after the settings above: configuration is read once, at import.
  const { logger } = await import("@musubi/config");
  const { auth } = await import("@musubi/auth");
  const { coreLinks, coreTenants, db, user } = await import("@musubi/db");
  const { count, eq, isNull } = await import("drizzle-orm");
  const { metricsRegistry } = await import("../metrics");
  const { handlerServerStatus } = await import("../handlers/server");
  const { handlerConfirmDeleteUser } = await import("../handlers/users");
  const { decryptSecret } = await import("../sync/crypto");
  const { checkCoreHealth } = await import("./health");
  const { startCoreFeeds } = await import("./feed");
  const core = await import("./index");
  const { deleteReleasedTenants } = await import("./tenants");
  // A second copy of the module shares nothing but the database, like another process.
  const elsewhere = await import(new URL("./tenants.ts?elsewhere", import.meta.url).href) as typeof import("./tenants");

  let logged = "";
  logger.sink = (_level, message, fields) => { logged += `${message} ${inspect(fields, { depth: 10 })}\n`; };
  const people: string[] = [];
  const makePerson = async () => {
    const id = `core-${randomUUID()}`;
    await db.insert(user).values({ id, name: "Person", email: `${id}@example.test`, emailVerified: true });
    people.push(id);
    return id;
  };
  const row = async (userID: string) => (await db.select().from(coreTenants).where(eq(coreTenants.userID, userID)))[0];
  const byID = async (tenantID: string) => (await db.select().from(coreTenants).where(eq(coreTenants.tenantID, tenantID)))[0];
  const waiting = async () => (await db.select({ value: count() }).from(coreTenants).where(isNull(coreTenants.userID)))[0].value;
  const called = (call: string) => door.calls.filter((made) => made === call).length;
  const metric = async (name: string) => (await metricsRegistry.getSingleMetric(name)!.get()).values[0].value;
  /** Whether the core has the tenant, asked past the door and the app. */
  const inCore = async (tenantID: string) => {
    const answer = await fetch(`${node.direct}/v1/admin/tenants/${tenantID}/stats`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` } });
    return answer.ok;
  };
  const confirmDeletion = async (userID: string) => {
    const token = randomUUID();
    const { internalAdapter } = await auth.$context;
    await internalAdapter.createVerificationValue({ identifier: `delete-account-${token}`, value: userID, expiresAt: new Date(Date.now() + 60_000) });
    let status = 0;
    const res = { status(code: number) { status = code; return this; }, json() { return this; } };
    await handlerConfirmDeleteUser({ body: { token } } as never, res as never);
    assert.equal(status, 200);
    assert.equal((await db.select().from(user).where(eq(user.id, userID))).length, 0, "the account is gone");
  };

  try {
    // ── The first need ──
    const ann = await makePerson();
    assert.equal(await core.findCoreTenant(ann), undefined, "looking for a tenant creates none");
    assert.deepEqual(door.calls, []);
    const same = await Promise.all(Array.from({ length: 5 }, () => core.ensureCoreTenant(ann)));
    assert.equal(new Set(same.map((tenant) => tenant.id)).size, 1);
    assert.deepEqual(door.calls, ["POST /v1/admin/tenants", "POST /v1/admin/tenants/{id}/keys"]);
    assert.equal((await same[0].client.GET("/v1/collections")).response.status, 200, "the key opens the tenant");
    const annRow = (await row(ann))!;
    assert.match(annRow.sealedKey!, /^[^:]+:[^:]+:[^:]+$/);
    assert.ok(!annRow.sealedKey!.includes("mk_") && !annRow.tenantID.includes(ann));
    assert.equal((await core.ensureCoreTenant(ann)).id, annRow.tenantID);
    assert.equal(called("POST /v1/admin/tenants"), 1, "a later need creates nothing");

    // Two processes: both ask the core, one tenant stays.
    const ben = await makePerson();
    let arrived = 0;
    let together!: () => void;
    const both = new Promise<void>((resolve) => { together = resolve; });
    door.before = async (call) => {
      if (call !== "POST /v1/admin/tenants") return;
      if (++arrived === 2) together();
      await both;
    };
    const [here, there] = await Promise.all([core.ensureCoreTenant(ben), elsewhere.ensureCoreTenant(ben)]);
    door.before = undefined;
    assert.equal(arrived, 2, "both created a tenant");
    assert.equal(here.id, there.id);
    assert.equal(await waiting(), 0, "the other one is deleted again");

    // The key did not arrive: the next need makes one for the same tenant.
    const cat = await makePerson();
    door.before = async (call) => { if (call.endsWith("/keys")) { door.shut(); throw new Error("cut"); } };
    await assert.rejects(core.ensureCoreTenant(cat), (error: unknown) => error instanceof core.CoreError && error.code === "unreachable");
    door.before = undefined;
    const unfinished = (await row(cat))!;
    assert.equal(unfinished.sealedKey, null);
    door.open = true;
    assert.equal((await core.ensureCoreTenant(cat)).id, unfinished.tenantID);

    // ── The change feed ──
    type News = { changes: CoreChange[] } | "everything";
    const seen: News[] = [];
    let wanted: ((news: News) => boolean) | undefined;
    let resolveWanted: (() => void) | undefined;
    let refuse = 0;
    const until = (what: string, test: (news: News) => boolean) => new Promise<void>((resolve, reject) => {
      const limit = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 30_000);
      const done = () => { clearTimeout(limit); wanted = undefined; resolve(); };
      if (seen.some(test)) done();
      else { wanted = test; resolveWanted = done; }
    });
    core.registerCoreFeedConsumer({
      async take(tenant, news) {
        assert.equal(tenant.id, annRow.tenantID, "only the tenant that changed");
        return {
          async save(tx) {
            // A write of the consumer, to see that it shares the fate of the place.
            await tx.insert(coreLinks).values({ tenantID: tenant.id, coreID: `seen-${randomUUID()}`, kind: "event", musubiID: randomUUID() });
            if (refuse > 0) { refuse--; throw new Error("the consumer cannot save this"); }
          },
          async saved() {
            seen.push(news);
            if (wanted?.(news)) resolveWanted!();
            throw new Error("the clients cannot be told"); // repeats nothing, as the order below shows
          },
        };
      },
    });
    // Only Ann has a feed to follow here.
    for (const other of [ben, cat]) await core.endCoreTenant(other);
    // What happens in the calendar does not depend on the app's connection.
    const calendarSide = createMusubi({ baseUrl: node.direct, credential: decryptSecret(annRow.sealedKey!) });
    const ownsKind = (type: string) => (news: News) => news !== "everything" && news.changes.some((change) => change.target.type === type);
    const links = async () => (await db.select({ value: count() }).from(coreLinks))[0].value;

    let reader = new AbortController();
    await startCoreFeeds(reader.signal);
    await until("the full read", (news) => news === "everything");
    const connected = await calendarSide.POST("/v1/accounts/dav", {
      body: { profile: "generic", server_url: node.dav.server_url, username: node.dav.username, password: node.dav.password },
    });
    assert.equal(connected.response.status, 200, JSON.stringify(connected.error));
    await until("the calendar", ownsKind("collection"));
    const calendar = (await calendarSide.GET("/v1/collections")).data!.collections![0].id!;
    const createEvent = async (name: string) => {
      const created = await calendarSide.POST("/v1/mutations", {
        params: { header: { "Idempotency-Key": name }, query: { wait: "all" } },
        body: { op: "create", kind: "event", collection: calendar,
          patch: { uid: `${name}@example.test`, title: name, start: "2026-12-01T10:00:00", timeZone: "Etc/UTC", duration: "PT1H" } },
      });
      assert.equal(created.data?.state, "synced", JSON.stringify(created.data ?? created.error));
      return created.data!.entity!;
    };
    const names = (id: string) => (news: News) => news !== "everything" && news.changes.some((change) => change.target.id === id);
    const firstEvent = await createEvent("first");
    await until("the first event", names(firstEvent));

    // The consumer fails: nothing of it is kept, the place stays and the same change comes again.
    refuse = 1;
    const linksBefore = await links();
    const seenBefore = seen.length;
    const secondEvent = await createEvent("second");
    await until("the second event after a failure", names(secondEvent));
    assert.equal(refuse, 0, "it did fail");

    // The app stops, the calendar goes on, the app starts again.
    reader.abort();
    const whileAway = await createEvent("while-away");
    assert.ok(!seen.some(names(whileAway)), "nobody reads now");
    reader = new AbortController();
    await startCoreFeeds(reader.signal);
    await until("what was missed", names(whileAway));
    // The connection breaks and comes back.
    door.shut();
    door.open = true;
    const afterCut = await createEvent("after-cut");
    await until("the event after the cut", names(afterCut));

    assert.equal(seen.filter((news) => news === "everything").length, 1, "one full read, at the beginning");
    const numbers = seen.flatMap((news) => (news === "everything" ? [] : news.changes.map((change) => change.seq)));
    assert.deepEqual(numbers, [...new Set(numbers)].sort((a, b) => a - b), "each change once and in order");
    assert.equal(await links() - linksBefore, seen.length - seenBefore, "writes of a failed attempt are not kept");

    // The place is not in this journal, as after the core was restored from a backup.
    reader.abort();
    await db.update(coreTenants).set({ feedCursor: 1_000_000 }).where(eq(coreTenants.tenantID, annRow.tenantID));
    seen.length = 0;
    reader = new AbortController();
    await startCoreFeeds(reader.signal);
    await until("the new full read", (news) => news === "everything");
    assert.equal(seen.length, 1);

    // ── The end of an account ──
    let accountThere: boolean | undefined;
    door.before = async (call) => {
      if (call !== "DELETE /v1/admin/tenants/{id}") return;
      accountThere = (await db.select().from(user).where(eq(user.id, ann))).length === 1;
      assert.equal(await core.findCoreTenant(ann), undefined, "no reads or writes any more");
    };
    await confirmDeletion(ann);
    door.before = undefined;
    assert.equal(accountThere, true, "the core learns of it before the account goes");
    assert.equal(await inCore(annRow.tenantID), false);
    assert.equal(await byID(annRow.tenantID), undefined);
    assert.equal(await links(), 0);
    reader.abort();

    // The core is away: the account goes anyway and the rest is finished later.
    const dan = await makePerson();
    const danTenant = await core.ensureCoreTenant(dan);
    assert.equal(await checkCoreHealth(), "ready");
    door.shut();
    await confirmDeletion(dan);
    const left = (await byID(danTenant.id))!;
    assert.deepEqual([left.userID, left.sealedKey], [null, null]);
    assert.equal(await metric("musubi_core_tenants_awaiting_deletion"), 1);
    assert.match(logged, /core\.tenant_deletion_waiting/);

    // ── The health of the server ──
    const status = () => {
      let answer: unknown[] = [];
      const res = { status(code: number) { answer = [code]; return this; }, json(body: unknown) { answer.push(body); return this; } };
      handlerServerStatus({} as never, res as never);
      return answer as [number, { ok: boolean; core: string }];
    };
    assert.equal(await checkCoreHealth(), "unavailable");
    assert.deepEqual([status()[0], status()[1].ok, status()[1].core], [200, true, "unavailable"]);
    assert.equal(await metric("musubi_core_up"), 0);
    await deleteReleasedTenants(new AbortController().signal);
    assert.equal(await waiting(), 1, "still away, still recorded");

    // An account deleted past the handler, such as by hand in the database.
    const eve = await makePerson();
    door.open = true;
    const eveTenant = await core.ensureCoreTenant(eve);
    await db.delete(user).where(eq(user.id, eve));
    assert.equal(await waiting(), 2);

    assert.equal(await checkCoreHealth(), "ready");
    assert.deepEqual([status()[1].ok, status()[1].core], [true, "ready"]);
    await deleteReleasedTenants(new AbortController().signal);
    assert.equal(await waiting(), 0);
    assert.deepEqual([await inCore(danTenant.id), await inCore(eveTenant.id)], [false, false]);

    // Nobody without an account gets a tenant, and none is left in the core.
    await assert.rejects(core.ensureCoreTenant(eve), (error: unknown) => error instanceof core.CoreError && error.code === "no_account");
    assert.equal(await waiting(), 0);

    assert.ok(!logged.includes("mk_") && !logged.includes(ADMIN_KEY), "no key is logged");
    console.log("the core beside the app: OK");
  } catch (error) {
    console.error(`${logged.slice(-6_000)}\n${node.log().slice(-6_000)}`);
    throw error;
  } finally {
    door.open = true;
    for (const id of people) await db.delete(user).where(eq(user.id, id));
    await db.delete(coreTenants).where(isNull(coreTenants.userID));
    await node.stop();
  }
}

main().then(() => process.exit(0), (error: unknown) => { console.error(error); process.exit(1); });
