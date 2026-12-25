import assert from "node:assert/strict";
import { test } from "node:test";
import { createFairWorkCoordinator, type WorkCandidate } from "./fair-work";
import { createProviderBudget, ProviderDispatchDeferred, parseProviderRetryAfter, requireBudgetContinuationWindow, type BudgetLeaf } from "./provider-budget";
import { dispatchNativeHttp } from "../../provider-google/src/http-dispatch";

const scope = { dimension: "account" as const, key: "stable-physical-row" };
const leaf: BudgetLeaf = { scopes: [scope], purpose: "mutation", method: "POST", targetKey: "target", incarnationKey: "grant-1", operationKey: "operation", attemptKey: "attempt" };
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
function budgetFixture() {
  let now = 0, capacity = 2, offline = false;
  const budget = createProviderBudget({ clock: { nowEpochMs: () => now, nowMonotonicMs: () => now },
    limit: () => ({ capacity, refillPerSecond: 2 }), retryPersistenceMs: 100, reservationLifetimeMs: 500, waitLimitMs: 86_400_000,
    cooldowns: { loadActive: async () => { if (offline) throw new Error("offline"); return []; }, extend: async () => [] }, schedule: () => () => {} });
  return { budget, advance: (ms: number) => { now += ms; }, reconfigure: () => { capacity = 3; }, offline: (value: boolean) => { offline = value; } };
}
test("deferral rejects invalid time, reason and dimensions and owns bounded metadata", () => {
  for (const retryAtMs of [-1, 0.1, Infinity, NaN, 253_402_300_800_000])
    assert.throws(() => new ProviderDispatchDeferred({ retryAtMs, reason: "credit", blockedDimensions: [] }));
  assert.throws(() => new ProviderDispatchDeferred({ retryAtMs: 0, reason: "fake" as "credit", blockedDimensions: [] }));
  assert.throws(() => new ProviderDispatchDeferred({ retryAtMs: 0, reason: "credit", blockedDimensions: ["email" as "account"] }));
  const dimensions: "account"[] = ["account"], error = new ProviderDispatchDeferred({ retryAtMs: 1, reason: "credit", blockedDimensions: dimensions });
  dimensions.length = 0; assert.deepEqual(error.deferral.blockedDimensions, ["account"]);
});
test("foreground reserve accepts only integers below capacity and defaults to the shared pool", async () => {
  const host = { async execute() { return { kind: "settled" as const, changedCalendarIDs: [] }; } };
  for (const [capacity, foregroundReserve] of [[1, 0], [4, 0], [4, 1], [4, 3]] as const) {
    const coordinator = createFairWorkCoordinator<string>({ capacity, foregroundReserve, host }); coordinator.close();
  }
  for (const [capacity, foregroundReserve] of [[1, 1], [4, 4], [4, 5], [4, -1], [4, 0.5], [4, NaN], [4, Infinity]] as const)
    assert.throws(() => createFairWorkCoordinator<string>({ capacity, foregroundReserve, host }), RangeError, `capacity ${capacity} reserve ${foregroundReserve}`);
  // Undefined keeps the shared pool: four background pulls may hold all four regular permits.
  const gate = deferred<void>(); let started = 0;
  const shared = createFairWorkCoordinator<string>({ capacity: 4, host: { async execute() { started++; await gate.promise; return { kind: "settled", changedCalendarIDs: [] }; } } });
  const reserved = createFairWorkCoordinator<string>({ capacity: 4, foregroundReserve: 1, host: { async execute() { started++; await gate.promise; return { kind: "settled", changedCalendarIDs: [] }; } } });
  const pull = (key: string): WorkCandidate<string> => ({ key, family: "pull", accountFairnessKey: key, laneKey: key, dueAtMs: 0, orderKey: key, collisionKeys: [key], hostRef: key });
  const jobs = ["a", "b", "c", "d"].flatMap(key => [shared.submit(pull(key)), reserved.submit(pull(key))]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(started, 7, "Shared pool admits four background pulls; the reserve admits three");
  assert.equal(reserved.snapshot().pending, 1);
  gate.resolve(); await Promise.all(jobs); shared.close(); reserved.close();
});
test("bootstrap failure stays fail-closed, schedules retry, and can recover through the same production port", async () => {
  const f = budgetFixture(); f.offline(true); await assert.rejects(f.budget.ready());
  assert.equal(f.budget.snapshot().persistenceBlocked, true);
  assert.throws(() => f.budget.admit(leaf), (e: unknown) => e instanceof ProviderDispatchDeferred && e.deferral.reason === "budget-persistence-pending");
  f.offline(false); assert.equal(await f.budget.flushPending(), true); assert.equal(f.budget.snapshot().ready, true); f.budget.close();
});
test("continuation retention preserves the exact original fault for durable long waits", () => {
  const long = new ProviderDispatchDeferred({ retryAtMs: 253_402_300_799_999, reason: "cooldown", blockedDimensions: ["account"] });
  assert.throws(() => requireBudgetContinuationWindow(long, 1000, 15_000), error => error === long);
  const short = new ProviderDispatchDeferred({ retryAtMs: 1500, reason: "credit", blockedDimensions: ["account"] });
  assert.doesNotThrow(() => requireBudgetContinuationWindow(short, 1000, 15_000));
  assert.doesNotThrow(() => requireBudgetContinuationWindow(new ProviderDispatchDeferred({ retryAtMs: 16_000, reason: "credit", blockedDimensions: [] }), 1000, 15_000));
});
test("consumed mutation permission is not refunded or reused and changed configuration starts empty", async () => {
  const f = budgetFixture(); await f.budget.ready(); assert.throws(() => f.budget.admit(leaf)); f.advance(1000);
  const token = f.budget.reserveMutation(leaf); f.budget.consume(token, leaf); assert.throws(() => f.budget.consume(token, leaf));
  f.budget.refundUnused(token); f.budget.admit(leaf); assert.throws(() => f.budget.admit(leaf), ProviderDispatchDeferred);
  f.advance(1000); const unused = f.budget.reserveMutation(leaf); f.reconfigure(); assert.throws(() => f.budget.admit(leaf));
  f.budget.refundUnused(unused); assert.throws(() => f.budget.admit(leaf), ProviderDispatchDeferred); f.budget.close();
});
test("physical account cooldown survives authorization incarnation changes", async () => {
  const f = budgetFixture(); await f.budget.ready(); await f.budget.observeCooldown({ scopes: [scope], notBeforeEpochMs: 5000 }); f.advance(1000);
  assert.throws(() => f.budget.admit({ ...leaf, incarnationKey: "grant-2" }), (e: unknown) => e instanceof ProviderDispatchDeferred && e.deferral.reason === "cooldown"); f.budget.close();
});
const LIMIT = 86_400_000;
test("a provider wait beyond the limit, in seconds, as a date or stored, ends at the limit; the next request asks again", async () => {
  const initialEpoch = 1_800_000_000_000, max = 253_402_300_799_999;
  const date = parseProviderRetryAfter("Fri, 31 Dec 9999 23:59:59 GMT", initialEpoch);
  const year = parseProviderRetryAfter("31536000", initialEpoch);
  assert(date.kind === "supported" && year.kind === "supported");
  const cases = [
    { stored: [], observed: { scopes: [scope], notBeforeEpochMs: year.notBeforeEpochMs, minimumDelayMs: year.minimumDelayMs } },
    { stored: [], observed: { scopes: [scope], notBeforeEpochMs: date.notBeforeEpochMs } },
    { stored: [{ scope, notBeforeEpochMs: max, minimumRemainingMs: max - initialEpoch }], observed: undefined },
  ];
  for (const { stored, observed } of cases) {
    let epoch = initialEpoch, mono = 0.2; const extended: number[] = [];
    const budget = createProviderBudget({ limit: () => undefined, clock: { nowEpochMs: () => epoch, nowMonotonicMs: () => mono },
      cooldowns: { loadActive: async () => stored, extend: async rows => { extended.push(...rows.map(row => row.notBeforeEpochMs)); return []; } },
      retryPersistenceMs: 1000, reservationLifetimeMs: 1000, waitLimitMs: LIMIT });
    await budget.ready();
    try {
      if (observed) await budget.observeCooldown(observed);
      assert.ok(extended.every(at => at <= initialEpoch + LIMIT), "Stored at most the limit");
      // A wall clock stepped back or forward does not stretch the wait.
      for (const step of [-1000, 2000]) {
        epoch = initialEpoch + step; mono = 0.3;
        assert.throws(() => budget.admit(leaf), (error: unknown) => error instanceof ProviderDispatchDeferred &&
          error.deferral.reason === "cooldown" && error.deferral.retryAtMs === epoch + Math.ceil(0.2 + LIMIT - mono));
      }
      mono = 0.2 + LIMIT + 1; assert.doesNotThrow(() => budget.admit(leaf));
      // A new wait counts anew from its own answer.
      await budget.observeCooldown({ scopes: [scope], notBeforeEpochMs: epoch + 5000 });
      assert.throws(() => budget.admit(leaf), (error: unknown) => error instanceof ProviderDispatchDeferred && error.deferral.retryAtMs === epoch + 5000);
    } finally { budget.close(); }
  }
});
test("ordinary cooldown retains the conservative monotonic duration and still expires", async () => {
  let epoch = 1000, mono = 0.2;
  const budget = createProviderBudget({ limit: () => undefined, clock: { nowEpochMs: () => epoch, nowMonotonicMs: () => mono },
    cooldowns: { loadActive: async () => [{ scope, notBeforeEpochMs: 2000, minimumRemainingMs: 1500 }], extend: async () => [] },
    retryPersistenceMs: 1000, reservationLifetimeMs: 1000, waitLimitMs: LIMIT });
  await budget.ready();
  try {
    epoch = 500; mono = 1499.2;
    assert.throws(() => budget.admit(leaf), (error: unknown) => error instanceof ProviderDispatchDeferred && error.deferral.retryAtMs === 501);
    mono = 1500.2; assert.doesNotThrow(() => budget.admit(leaf));
  } finally { budget.close(); }
});
test("request during active work runs a later host claim instead of joining the captured generation", async () => {
  const gate = deferred<void>(), firstStarted = deferred<void>(); let calls = 0;
  const c: WorkCandidate<string> = { key: "work", accountFairnessKey: "account", laneKey: "stream", family: "pull", dueAtMs: 0, orderKey: "1", collisionKeys: ["resource"], hostRef: "work" };
  const coordinator = createFairWorkCoordinator({ capacity: 2, host: { async execute() { if (++calls === 1) { firstStarted.resolve(); await gate.promise; } return { kind: "settled" as const, changedCalendarIDs: [] }; } } });
  try { const first = coordinator.submit(c); await firstStarted.promise; const newer = coordinator.submit(c); gate.resolve(); await Promise.all([first, newer]); assert.equal(calls, 2); }
  finally { gate.resolve(); coordinator.close(); }
});
test("decorator cannot fabricate a response or retain an aborted raw capability", async () => {
  let calls = 0;
  await assert.rejects(dispatchNativeHttp({ dispatch: async () => new Response() }, "https://fixture.test/", {}, async () => { calls++; return new Response(); },
    { nowMonotonicMs: () => 0 }, () => {})); assert.equal(calls, 0);
  const controller = new AbortController();
  await assert.rejects(dispatchNativeHttp({ async dispatch(_request, send) { controller.abort(); return send(); } }, "https://fixture.test/", { signal: controller.signal },
    async () => { calls++; return new Response(); }, { nowMonotonicMs: () => 0 }, () => { throw new Error("No no-send metric"); })); assert.equal(calls, 0);
});
test("external Retry-After parsing distinguishes invalid, unsupported and supported hints", () => {
  for (const value of ["not-a-date", "-1", "1.5", "", "2026-10-26"]) assert.equal(parseProviderRetryAfter(value, 0).kind, "invalid");
  assert.equal(parseProviderRetryAfter("9999999999999999999999999999999", 0).kind, "unsupported");
  assert.deepEqual(parseProviderRetryAfter("2", 1000), { kind: "supported", notBeforeEpochMs: 3000, minimumDelayMs: 2000 });
  assert.deepEqual(parseProviderRetryAfter("Mon, 26 Oct 2026 10:00:00 GMT", 0), { kind: "supported", notBeforeEpochMs: Date.parse("2026-10-26T10:00:00Z") });
  // asctime has no zone and is UTC whatever the process time zone.
  const zone = process.env.TZ; process.env.TZ = "Europe/Prague";
  try {
    assert.equal(new Date(Date.UTC(2026, 9, 26, 10)).getHours(), 11, "The process runs an hour off UTC");
    assert.deepEqual(parseProviderRetryAfter("Mon Oct 26 10:00:00 2026", 0), { kind: "supported", notBeforeEpochMs: Date.parse("2026-10-26T10:00:00Z") });
    assert.deepEqual(parseProviderRetryAfter("Mon Oct  5 10:00:00 2026", 0), { kind: "supported", notBeforeEpochMs: Date.parse("2026-10-05T10:00:00Z") });
  } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
});
test("overlapping inherited children cannot send concurrently under one parent permit", async () => {
  const gate = deferred<void>(); let children = 0;
  const candidate: WorkCandidate<string> = { key: "parent", family: "pull", accountFairnessKey: "A", laneKey: "lane", orderKey: "1", dueAtMs: 0, collisionKeys: ["resource"], hostRef: "parent" };
  const coordinator = createFairWorkCoordinator<string>({ capacity: 1, host: { async execute(_c, permit) {
    const first = coordinator.runChild(permit, candidate, async () => { children++; await gate.promise; return { kind: "settled", changedCalendarIDs: [] }; });
    const second = await coordinator.runChild(permit, candidate, async () => { children++; throw new Error("Must not overlap"); });
    assert.deepEqual(second, { kind: "skipped", reason: "not-eligible" }); gate.resolve(); await first;
    return { kind: "settled", changedCalendarIDs: [] };
  } } });
  try { await coordinator.submit(candidate); assert.equal(children, 1); } finally { gate.resolve(); coordinator.close(); }
});
test("unclaimable re-offers back off while a ready account progresses", async () => {
  let now = 0, a = 0, b = 0;
  const item = (key: string): WorkCandidate<string> => ({ key, family: "pull", accountFairnessKey: key, laneKey: key, orderKey: key, dueAtMs: 0, collisionKeys: [key], hostRef: key });
  const coordinator = createFairWorkCoordinator<string>({ capacity: 2, nowMs: () => now, schedule: () => () => {}, host: {
    candidates: async () => ({ candidates: [item("A"), ...(!b ? [item("B")] : [])] }),
    async execute(c) { if (c.key === "A") { a++; return { kind: "skipped", reason: "not-eligible" }; } b++; return { kind: "settled", changedCalendarIDs: [] }; },
  } });
  try { coordinator.kick(); for (let i = 0; i < 100; i++) await Promise.resolve(); assert.equal(a, 1); assert.equal(b, 1);
    now = 99; coordinator.kick(); for (let i = 0; i < 30; i++) await Promise.resolve(); assert.equal(a, 1);
    now = 100; coordinator.kick(); for (let i = 0; i < 50; i++) await Promise.resolve(); assert.equal(a, 2);
  } finally { coordinator.close(); }
});
test("parked account cannot fill pending capacity and cancelled continuation never sends", async () => {
  const started = deferred<void>(), controller = new AbortController(); let sends = 0, b = 0;
  const item = (key: string, account = key): WorkCandidate<string> => ({ key, family: "pull", accountFairnessKey: account, laneKey: key, orderKey: key, dueAtMs: 0, collisionKeys: [key], hostRef: key });
  const coordinator = createFairWorkCoordinator<string>({ capacity: 2, candidateLimit: 8, nowMs: () => 0, schedule: () => () => {}, host: {
    async execute(c, permit) { if (c.key === "A") { started.resolve(); await coordinator.park(permit, 10_000, controller.signal); sends++; } else b++;
      return { kind: "settled", changedCalendarIDs: [] }; },
  } });
  const a = coordinator.submit(item("A")); void a.catch(() => {});
  try { await started.promise; const queued = Array.from({ length: 20 }, (_, i) => coordinator.submit(item(`A-${i}`, "A")).catch(() => undefined));
    await coordinator.submit(item("B")); assert.equal(b, 1); assert(coordinator.snapshot().pending <= 8);
    controller.abort(new Error("cancel")); await assert.rejects(a); assert.equal(sends, 0); coordinator.close(); await Promise.all(queued);
  } finally { controller.abort(); coordinator.close(); }
});
test("four parked regular jobs reserve auxiliary headroom and overload new regular work explicitly", async () => {
  const started = deferred<void>(); let regular = 0, auxiliary = 0;
  const item = (key: string, account = key): WorkCandidate<string> => ({ key, family: "pull", accountFairnessKey: account, laneKey: key, orderKey: key, dueAtMs: 0, collisionKeys: [], hostRef: key });
  const coordinator = createFairWorkCoordinator<string>({ capacity: 4, nowMs: () => 0, schedule: () => () => {}, host: {
    async execute(c, permit) {
      if (c.auxiliary) { auxiliary++; return { kind: "settled", changedCalendarIDs: [] }; }
      if (++regular === 4) started.resolve(); await coordinator.park(permit, 60_000);
      return { kind: "settled", changedCalendarIDs: [] };
    },
  } });
  const parents = ["A", "B", "C", "D"].map(key => coordinator.submit(item(key)).catch(() => undefined));
  try { await started.promise; for (let i = 0; i < 20; i++) await Promise.resolve();
    await assert.rejects(coordinator.submit(item("healthy")), (e: unknown) => e instanceof ProviderDispatchDeferred && e.deferral.reason === "work-capacity");
    await Promise.all(["A", "B", "C", "D"].map(key => coordinator.submit({ ...item(`aux-${key}`, key), auxiliary: true })));
    assert.equal(auxiliary, 4); assert(coordinator.snapshot().regularLogical <= 4); assert(coordinator.snapshot().auxiliaryLogical <= 4);
  } finally { coordinator.close(); await Promise.all(parents); }
});

test("HTTP leaf failure rejects queued siblings but permits a subsequently handled fallback", async () => {
  const entered = deferred<void>(), release = deferred<void>(); let siblingSends = 0, fallbackSends = 0;
  let retained!: () => void;
  const item: WorkCandidate<string> = { key: "A", family: "pull", accountFairnessKey: "A", laneKey: "A", orderKey: "A", dueAtMs: 0, collisionKeys: ["resource"], hostRef: "A" };
  const coordinator = createFairWorkCoordinator({ capacity: 1, host: { async execute(_c, permit, signal) {
    const failure = new Error("Controlled native failure");
    const first = coordinator.runHttpLeaf(permit, async assertCurrent => {
      retained = assertCurrent; entered.resolve(); await release.promise; throw failure;
    }, signal);
    const sibling = coordinator.runHttpLeaf(permit, async assertCurrent => { assertCurrent(); siblingSends++; return new Response(); }, signal);
    const results = await Promise.allSettled([first, sibling]);
    assert.ok(results.every(result => result.status === "rejected" && result.reason === failure));
    assert.throws(retained, /inactive work permit/);
    const fallback = await coordinator.runHttpLeaf(permit, async assertCurrent => { assertCurrent(); fallbackSends++; return new Response(null, { status: 404 }); }, signal);
    assert.equal(fallback.status, 404, "Returned HTTP failure statuses are not thrown or rewritten");
    const throttle = await coordinator.runHttpLeaf(permit, async assertCurrent => { assertCurrent(); return new Response(null, { status: 429 }); }, signal);
    assert.equal(throttle.status, 429);
    return { kind: "settled" as const, changedCalendarIDs: [] };
  } } });
  try { const work = coordinator.submit(item); await entered.promise; release.resolve(); await work;
    assert.equal(siblingSends, 0); assert.equal(fallbackSends, 1);
  } finally { release.resolve(); coordinator.close(); }
});

test("cancelling a queued HTTP leaf removes only that waiter and preserves FIFO", async () => {
  const entered = deferred<void>(), release = deferred<void>(), queued = new AbortController(); const sends: string[] = [];
  const item: WorkCandidate<string> = { key: "A", family: "pull", accountFairnessKey: "A", laneKey: "A", orderKey: "A", dueAtMs: 0, collisionKeys: [], hostRef: "A" };
  const coordinator = createFairWorkCoordinator({ capacity: 1, host: { async execute(_c, permit, signal) {
    const first = coordinator.runHttpLeaf(permit, async assertCurrent => { entered.resolve(); await release.promise; assertCurrent(); sends.push("first"); }, signal);
    const cancelled = coordinator.runHttpLeaf(permit, async assertCurrent => { assertCurrent(); sends.push("cancelled"); }, queued.signal);
    const last = coordinator.runHttpLeaf(permit, async assertCurrent => { assertCurrent(); sends.push("last"); }, signal);
    const result = await Promise.allSettled([first, cancelled, last]);
    assert.deepEqual(result.map(value => value.status), ["fulfilled", "rejected", "fulfilled"]);
    assert.equal(result[1]!.status === "rejected" && result[1]!.reason, queued.signal.reason);
    return { kind: "settled" as const, changedCalendarIDs: [] };
  } } });
  try { const work = coordinator.submit(item); await entered.promise; queued.abort(new Error("Queued caller cancelled")); release.resolve(); await work;
    assert.deepEqual(sends, ["first", "last"]);
  } finally { release.resolve(); coordinator.close(); }
});

test("an active HTTP caller abort preserves a later fallback until the old dispatch settles", async () => {
  const entered = deferred<void>(), release = deferred<void>(), fallbackQueued = deferred<void>();
  const caller = new AbortController(); let siblingSends = 0, fallbackSends = 0, oldSettled = false;
  const item: WorkCandidate<string> = { key: "A", family: "pull", accountFairnessKey: "A", laneKey: "A", orderKey: "A", dueAtMs: 0, collisionKeys: ["resource"], hostRef: "A" };
  const coordinator = createFairWorkCoordinator({ capacity: 1, host: { async execute(_c, permit, signal) {
    const first = coordinator.runHttpLeaf(permit, async () => {
      entered.resolve(); await release.promise; oldSettled = true; caller.signal.throwIfAborted();
    }, caller.signal);
    const sibling = coordinator.runHttpLeaf(permit, async assertCurrent => { assertCurrent(); siblingSends++; }, signal);
    const results = await Promise.allSettled([first, sibling]);
    assert.ok(results.every(result => result.status === "rejected" && result.reason === caller.signal.reason));
    const fallback = coordinator.runHttpLeaf(permit, async assertCurrent => {
      assertCurrent(); assert.ok(oldSettled, "Fallback waits for the aborted native execution to settle"); fallbackSends++;
    }, signal);
    fallbackQueued.resolve(); await fallback;
    return { kind: "settled" as const, changedCalendarIDs: [] };
  } } });
  try { const work = coordinator.submit(item); void work.catch(() => {});
    await entered.promise; caller.abort(new Error("Active caller cancelled")); await fallbackQueued.promise;
    assert.equal(fallbackSends, 0); release.resolve(); await work;
    assert.equal(siblingSends, 0); assert.equal(fallbackSends, 1);
  } finally { release.resolve(); coordinator.close(); }
});

test("closing parent work rejects active and queued HTTP leaves before another send", async () => {
  const entered = deferred<void>(), release = deferred<void>(); let sends = 0;
  const item: WorkCandidate<string> = { key: "A", family: "pull", accountFairnessKey: "A", laneKey: "A", orderKey: "A", dueAtMs: 0, collisionKeys: ["resource"], hostRef: "A" };
  const coordinator = createFairWorkCoordinator({ capacity: 1, host: { async execute(_c, permit, signal) {
    const first = coordinator.runHttpLeaf(permit, async assertCurrent => { entered.resolve(); await release.promise; assertCurrent(); sends++; }, signal);
    const sibling = coordinator.runHttpLeaf(permit, async assertCurrent => { assertCurrent(); sends++; }, signal);
    const result = await Promise.allSettled([first, sibling]);
    assert.deepEqual(result.map(value => value.status), ["rejected", "rejected"]);
    return { kind: "settled" as const, changedCalendarIDs: [] };
  } } });
  try { const work = coordinator.submit(item); await entered.promise; coordinator.close(); release.resolve(); await work;
    assert.equal(sends, 0);
  } finally { release.resolve(); coordinator.close(); }
});

test("HTTP cannot enter under an independently parked or expired permit", async () => {
  const parked = deferred<void>(); let now = 0, sends = 0, captured!: Parameters<ReturnType<typeof createFairWorkCoordinator>["park"]>[0];
  const item: WorkCandidate<string> = { key: "A", family: "pull", accountFairnessKey: "A", laneKey: "A", orderKey: "A", dueAtMs: 0, collisionKeys: ["resource"], hostRef: "A" };
  const coordinator = createFairWorkCoordinator({ capacity: 1, nowMs: () => now, schedule: () => () => {}, host: { async execute(_c, permit, signal) {
    captured = permit; const waiting = coordinator.park(permit, 1000, signal); parked.resolve();
    await assert.rejects(coordinator.runHttpLeaf(permit, async assertCurrent => { assertCurrent(); sends++; }, signal), /inactive work permit/);
    await waiting;
    return { kind: "settled" as const, changedCalendarIDs: [] };
  } } });
  try { const work = coordinator.submit(item); await parked.promise;
    for (let i = 0; i < 30; i++) await Promise.resolve();
    now = 1000; coordinator.kick(); await work;
    for (let i = 0; i < 30; i++) await Promise.resolve();
    await assert.rejects(coordinator.runHttpLeaf(captured, async () => { sends++; }), /inactive work permit/);
    assert.equal(sends, 0);
  } finally { coordinator.close(); }
});
test("a stale page entry's refused claim neither defers nor delays a newer request for the same work", async () => {
  let now = 0, running = 0, overlap = 0; const calls: string[] = [];
  const page = deferred<void>(), staleClaim = deferred<void>();
  const item = (key: string, foreground = false): WorkCandidate<string> => ({ key, family: "pull", accountFairnessKey: key, laneKey: key, orderKey: key, dueAtMs: 0, collisionKeys: [key], hostRef: foreground ? "request" : "page", foreground });
  const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  for (const order of ["after-refusal", "during-stale-claim"] as const) {
    calls.length = 0; let offered = false;
    const coordinator = createFairWorkCoordinator<string>({ capacity: 2, nowMs: () => now, schedule: () => () => {}, host: {
      candidates: async () => { if (offered) return { candidates: [] }; offered = true; await page.promise; return { candidates: [item("A")] }; },
      async execute(c) {
        calls.push(c.hostRef); running++; overlap = Math.max(overlap, running);
        try {
          if (c.hostRef === "request") return { kind: "settled", changedCalendarIDs: ["A"] };
          if (order === "during-stale-claim") await staleClaim.promise;
          return { kind: "skipped", reason: "not-eligible" };
        } finally { running--; }
      },
    } });
    try {
      coordinator.kick(); await settle(); page.resolve(); await settle();
      assert.deepEqual(calls, ["page"], order);
      let result: unknown; const request = coordinator.submit(item("A", true)).then(value => { result = value; });
      await settle(); if (order === "during-stale-claim") { staleClaim.resolve(); await settle(); }
      assert.deepEqual(result, { kind: "settled", changedCalendarIDs: ["A"] }, order); await request;
      assert.deepEqual(calls, ["page", "request"], order); assert.equal(overlap, 1, order);
    } finally { coordinator.close(); }
  }
});
test("repeatedly refused work stays throttled for background offers after a request claims it", async () => {
  let now = 0, claims = 0;
  const item = (foreground = false): WorkCandidate<string> => ({ key: "A", family: "pull", accountFairnessKey: "A", laneKey: "A", orderKey: "A", dueAtMs: 0, collisionKeys: ["A"], hostRef: "A", foreground });
  const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  const coordinator = createFairWorkCoordinator<string>({ capacity: 2, nowMs: () => now, schedule: () => () => {}, host: {
    candidates: async () => ({ candidates: [item()] }),
    async execute() { claims++; return { kind: "skipped", reason: "lost-lease" }; },
  } });
  try {
    coordinator.kick(); await settle(); assert.equal(claims, 1);
    let result: unknown; void coordinator.submit(item(true)).then(value => { result = value; }); await settle();
    assert.deepEqual(result, { kind: "skipped", reason: "lost-lease" }, "the request lifts the throttle of the background entry it joins"); assert.equal(claims, 2);
    for (let i = 0; i < 20; i++) { coordinator.kick(); await settle(); }
    assert.equal(claims, 2, "background offers of refused work wait out the backoff");
    now = 100; coordinator.kick(); await settle(); assert.equal(claims, 3);
  } finally { coordinator.close(); }
});
test("host deferrals, failures and the all-parked capacity drop still bind a newer request", async () => {
  const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  const item = (key: string, foreground = false): WorkCandidate<string> => ({ key, family: "pull", accountFairnessKey: key, laneKey: key, orderKey: key, dueAtMs: 0, collisionKeys: [key], hostRef: foreground ? "request" : "page", foreground });
  for (const outcome of ["deferred", "failure"] as const) {
    const calls: string[] = []; let offered = false;
    const coordinator = createFairWorkCoordinator<string>({ capacity: 2, nowMs: () => 0, schedule: () => () => {}, host: {
      candidates: async () => { if (offered) return { candidates: [] }; offered = true; return { candidates: [item("A")] }; },
      async execute(c) { calls.push(c.hostRef); if (outcome === "failure") throw new Error("provider failed");
        return { kind: "deferred", retryAtMs: 500, changedCalendarIDs: [] }; },
      onFailure() {},
    } });
    try {
      coordinator.kick(); await settle(); assert.deepEqual(calls, ["page"], outcome);
      assert.deepEqual(await coordinator.submit(item("A", true)), { kind: "deferred", retryAtMs: outcome === "failure" ? 1000 : 500, changedCalendarIDs: [] }, outcome);
      assert.deepEqual(calls, ["page"], outcome);
    } finally { coordinator.close(); }
  }
  const controller = new AbortController(), parked = deferred<void>(); const calls: string[] = [];
  const coordinator = createFairWorkCoordinator<string>({ capacity: 1, nowMs: () => 0, schedule: () => () => {}, host: {
    async execute(c, permit) { calls.push(c.key); if (c.key === "P") { parked.resolve(); await coordinator.park(permit, 10_000, controller.signal); }
      return { kind: "settled", changedCalendarIDs: [] }; },
  } });
  const holder = coordinator.submit(item("P")); void holder.catch(() => {});
  try {
    await parked.promise; await settle();
    await assert.rejects(coordinator.submit(item("A")), (error: unknown) => error instanceof ProviderDispatchDeferred && error.deferral.reason === "work-capacity");
    assert.deepEqual(await coordinator.submit(item("A", true)), { kind: "deferred", retryAtMs: 1000, changedCalendarIDs: [] });
    assert.deepEqual(calls, ["P"]);
  } finally { controller.abort(); coordinator.close(); }
});
const turns = async (count = 30) => { for (let i = 0; i < count; i++) await Promise.resolve(); };
const settledWork = { kind: "settled" as const, changedCalendarIDs: [] };
const work = (key: string, more: Partial<WorkCandidate<string>> = {}): WorkCandidate<string> =>
  ({ key, family: "event-delivery", accountFairnessKey: key, laneKey: key, dueAtMs: 0, orderKey: key, collisionKeys: [key], hostRef: key, ...more });
test("a drain finishes the running delivery, begins no other and tells its callers it is left", async () => {
  const gate = deferred<void>(), started: string[] = []; let lookups = 0;
  const coordinator = createFairWorkCoordinator<string>({ capacity: 1, nowMs: () => 50, host: {
    async candidates() { lookups++; return { candidates: [work("durable")] }; },
    async execute(candidate) { started.push(candidate.key); await gate.promise; return settledWork; } } });
  const running = coordinator.submit(work("a")); await turns();
  const queued = coordinator.submit(work("b")); await turns();
  const before = lookups; let ended = false;
  const drain = coordinator.drain(100).then(() => { ended = true; });
  const left = { kind: "deferred", retryAtMs: 50, changedCalendarIDs: [] };
  assert.deepEqual(await queued, left); assert.deepEqual(await coordinator.submit(work("c")), left);
  await turns(); assert.equal(ended, false);
  gate.resolve(); assert.deepEqual(await running, settledWork); await drain;
  assert.deepEqual(started, ["a"]); assert.equal(lookups, before, "No candidate is looked up while draining");
  await coordinator.drain(100); coordinator.close();
});
test("a drain ends background reads with a deferral and still admits what running work needs", async () => {
  const gate = deferred<void>(), refreshed = deferred<string>(), reasons: unknown[] = [];
  const coordinator: ReturnType<typeof createFairWorkCoordinator<string>> = createFairWorkCoordinator<string>({ capacity: 4, nowMs: () => 50, host: { async execute(candidate, permit, signal) {
    if (candidate.key === "read") await new Promise((_, reject) => signal.addEventListener("abort", () => { reasons.push(signal.reason); reject(signal.reason); }));
    if (candidate.key === "write") { await gate.promise; assert.equal(await coordinator.parkUntil(permit, refreshed.promise), "token"); }
    if (candidate.key === "refresh") refreshed.resolve("token");
    return settledWork;
  } } });
  const read = assert.rejects(coordinator.submit(work("read", { family: "pull" })), ProviderDispatchDeferred);
  const write = coordinator.submit(work("write")); await turns();
  const drain = coordinator.drain(100); await read; assert.ok(reasons[0] instanceof ProviderDispatchDeferred);
  gate.resolve(); await turns();
  assert.deepEqual(await coordinator.submit(work("refresh", { family: "pull", accountFairnessKey: "write", auxiliary: true })), settledWork);
  assert.deepEqual(await coordinator.submit(work("request", { family: "pull", foreground: true })), settledWork);
  assert.deepEqual(await write, settledWork); await drain; coordinator.close();
});
test("a drain lets running work wait for a time inside it and refuses a longer wait", async () => {
  let now = 0; const wakes: (() => void)[] = [], gate = deferred<void>();
  const coordinator = createFairWorkCoordinator<string>({ capacity: 4, nowMs: () => now, schedule: run => { wakes.push(run); return () => {}; },
    host: { async execute(candidate, permit) {
      if (candidate.key === "late") await gate.promise;
      await coordinator.park(permit, candidate.key === "short" ? 80 : 200); return settledWork; } } });
  const short = coordinator.submit(work("short")), long = assert.rejects(coordinator.submit(work("long")), ProviderDispatchDeferred),
    late = assert.rejects(coordinator.submit(work("late")), ProviderDispatchDeferred);
  await turns(); const drain = coordinator.drain(100);
  await long; gate.resolve(); await late;
  now = 80; for (const wake of wakes.splice(0)) wake();
  assert.deepEqual(await short, settledWork); await drain; coordinator.close();
});
