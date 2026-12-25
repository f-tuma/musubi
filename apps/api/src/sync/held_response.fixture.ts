import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, eventOutbox, requestEventDeliveryRetry, type EventOutboxRow, type ProviderRsvpReceipt } from "@musubi/db";

const DAY = 86_400_000;
export const readRow = async (id: string) => (await db.select().from(eventOutbox).where(eq(eventOutbox.id, id)))[0]!;
const change = (id: string, values: Partial<typeof eventOutbox.$inferInsert>) => db.update(eventOutbox).set(values).where(eq(eventOutbox.id, id));

/** The response stopped for want of a sign-in before any request, two days ago. */
export const holdResponse = (id: string) => change(id, { status: "blocked", errorCode: "provider-reconnect-required", createdAt: new Date(Date.now() - 2 * DAY) });

/** Runs the delivery; `mark` hears before each Graph action whether the row's dispatch was already saved. */
export async function withSavedDispatch(id: string, mark: (saved: boolean) => void, deliver: () => Promise<unknown>) {
  const { fetch } = globalThis;
  globalThis.fetch = async (input, init) => { if (init?.method === "POST") mark(!!(await readRow(id)).payload.rsvp?.graphDispatch); return fetch(input, init); };
  try { await deliver(); } finally { globalThis.fetch = fetch; }
}

/** A newer response replaces the held one and goes out once; any other
 * unfinished response still refuses it. */
export async function proveNewerResponseReplacesHeld(f: {
  actor: string; eventID: string; writes: () => number;
  /** `duringRead` runs while the provider is read for the new response. */
  send: (response: "accepted" | "declined", operationID: string, duringRead?: () => Promise<void>) => Promise<ProviderRsvpReceipt>;
  deliver: (id: string) => Promise<unknown>;
}) {
  const asked = { held: randomUUID(), newer: randomUUID() };
  const held = (await f.send("declined", asked.held)).operationID; await holdResponse(held);
  const before = await readRow(held), { payload } = before, rows = () => db.select().from(eventOutbox).where(eq(eventOutbox.userID, f.actor));
  const seen = { isEcho: false, deleted: false, externalEventId: before.externalEventID!, observedAt: new Date().toISOString() };
  const upcoming = { ...payload.event, start: new Date(Date.now() + 7 * DAY), end: new Date(Date.now() + 8 * DAY), timeModel: undefined, seriesID: null, originalStart: null };
  const marked = (startedAt: string) => { const { googleDelivery, caldavDelivery, ...rsvp } = payload.rsvp!, delivery = googleDelivery ?? caldavDelivery;
    return { payload: { ...payload, rsvp: delivery ? { ...rsvp, [googleDelivery ? "googleDelivery" : "caldavDelivery"]: { ...delivery, startedAt } } : { ...rsvp, graphDispatch: { kind: "graph-rsvp-dispatch", version: 1, startedAt } } } }; };
  for (const [name, values] of Object.entries({
    "queued again": { status: "retry" }, "may have been written": { uncertain: true }, "stopped for another reason": { errorCode: "provider-rejected" },
    "request started": marked(new Date().toISOString()), "unreadable marker": marked("unreadable"),
    "changed at the provider": { remoteSnapshot: { ...seen, etag: '"other"' } }, "deleted at the provider": { remoteSnapshot: { ...seen, deleted: true } },
    "goes out by itself": { createdAt: new Date(), payload: { ...payload, event: upcoming } },
  }) as [string, Partial<EventOutboxRow>][]) {
    await change(held, values);
    await assert.rejects(f.send("accepted", asked.newer), /pending operation/, name);
    await change(held, { status: before.status, uncertain: before.uncertain, errorCode: before.errorCode, payload, remoteSnapshot: before.remoteSnapshot, createdAt: before.createdAt });
  }
  // Another unfinished change of the event next to the held response.
  const other = randomUUID(); await db.insert(eventOutbox).values({ ...before, id: other, mutationID: randomUUID(), status: "pending", errorCode: null });
  await assert.rejects(f.send("accepted", asked.newer), /pending operation/); await db.delete(eventOutbox).where(eq(eventOutbox.id, other));
  // The person sends the held one while the provider is read for the newer one.
  await assert.rejects(f.send("accepted", asked.newer, async () => { await requestEventDeliveryRetry(f.actor, before.eventID, held); }), /pending operation/);
  assert.deepEqual([(await rows()).length, (await readRow(held)).status], [1, "retry"]); await holdResponse(held);

  const newer = (await f.send("accepted", asked.newer)).operationID;
  const ended = await readRow(held); assert.deepEqual([ended.status, ended.errorCode], ["not-needed", "replaced-by-newer-response"]);
  await f.deliver(held); await f.deliver(newer);
  const sent = await readRow(newer); assert.deepEqual([sent.status, sent.errorCode, sent.payload.rsvp!.request.response, f.writes()], ["completed", null, "accepted", 1], "one write, with the newest answer");
  const replay = await f.send("declined", asked.held); assert.deepEqual(replay, { operationID: held, replayed: true, status: "not-needed" });
  assert.deepEqual([(await rows()).length, f.writes()], [2, 1]);
}
