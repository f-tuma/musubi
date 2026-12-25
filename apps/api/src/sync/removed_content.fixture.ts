import assert from "node:assert/strict";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import { db, eventOutbox, events, removeDeletedContent, taskOutbox, tasks } from "@musubi/db";

// Older than anything another test of the same database deletes.
const deleted = new Date("1990-01-01T00:00:00.000Z"), limit = new Date("1990-01-02T00:00:00.000Z");

/** Deletes the event, or the whole series, long ago and lets the cleanup take its text away. */
export async function removeEventContent(eventID: string) {
  await db.update(events).set({ deletedAt: deleted }).where(and(or(eq(events.id, eventID), eq(events.seriesID, eventID)), or(isNull(events.deletedAt), ne(events.deletedAt, deleted))));
  assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
  const rows = await db.select().from(eventOutbox).where(eq(eventOutbox.eventID, eventID));
  assert.ok(rows.length && rows.every(row => row.payload.contentRemoved && row.payload.event.title === "" && !row.payload.event.description && !row.payload.event.location));
}

export async function removeTaskContent(taskID: string) {
  await db.update(tasks).set({ deletedAt: deleted }).where(eq(tasks.id, taskID));
  assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
  const rows = await db.select().from(taskOutbox).where(eq(taskOutbox.taskID, taskID));
  assert.ok(rows.length && rows.every(row => row.payload.contentRemoved && row.payload.task.title === "" && !row.payload.task.description));
}
