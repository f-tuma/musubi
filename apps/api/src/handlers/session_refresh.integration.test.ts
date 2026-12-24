import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { databaseLocks } from "./database_locks.fixture";
import { checks, setUp } from "./social_account.fixture";

// A session row says within an hour when its person was last here. Moving it
// must change nothing else: not who is signed in, for how long, or in which session.

const MINUTE = 60_000, WEEK = 7 * 24 * 60 * MINUTE;

async function main() {
  const { makeUser, newSession, send, sessionCookie, cleanUp, db, tables: { session } } = await setUp();
  const { check, finish } = checks();
  const { holding, waiting, close } = databaseLocks();

  /** A browser whose session was last moved this long ago. */
  async function browser(ageMs: number) {
    const { id } = await makeUser();
    const token = await newSession(id);
    const movedAt = new Date(Date.now() - ageMs);
    await db.update(session).set({ updatedAt: movedAt, expiresAt: new Date(movedAt.getTime() + WEEK) }).where(eq(session.token, token));
    const [name, value] = await sessionCookie(token);
    const row = async () => (await db.select().from(session).where(eq(session.userId, id)));
    const open = () => send("/api/auth/get-session", { cookies: new Map([[name, value]]) });
    return { id, token, name, row, open, before: (await row())[0] };
  }

  try {
    await check("a session used within the hour is only read", async () => {
      const { open, row, before } = await browser(55 * MINUTE);
      const response = await open();
      assert.equal(response.headers.getSetCookie().length, 0);
      assert.deepEqual(await row(), [before]);
    });

    await check("after an hour it moves to now, for 7 days, and stays the same session", async () => {
      const { open, row, before, name } = await browser(65 * MINUTE);
      const from = Date.now();
      const response = await open();
      const [after, ...others] = await row();
      assert.equal(others.length, 0);
      assert.ok(after.updatedAt.getTime() >= from - 1_000);
      assert.ok(Math.abs(after.expiresAt.getTime() - from - WEEK) < MINUTE);
      assert.deepEqual({ ...after, updatedAt: null, expiresAt: null }, { ...before, updatedAt: null, expiresAt: null });
      assert.ok(response.headers.getSetCookie().some((line) => line.startsWith(`${name}=`)), "the browser's cookie is renewed with it");
    });

    await check("two requests that move it at once both stay signed in", async () => {
      const { open, row, token, id } = await browser(65 * MINUTE);
      const both = await holding("SELECT 1 FROM session WHERE token = $1 FOR UPDATE", [token], async () => {
        const requests = [open(), open()];
        await waiting(2);
        return requests;
      });
      for (const response of await Promise.all(both)) {
        assert.equal(response.status, 200);
        assert.equal((await response.json() as { user: { id: string } }).user.id, id);
      }
      assert.equal((await row()).length, 1);
    });

    await check("a session deleted while it is being moved stays deleted", async () => {
      const { open, row, token } = await browser(65 * MINUTE);
      const late = await holding("SELECT 1 FROM session WHERE token = $1 FOR UPDATE", [token], async () => {
        const removal = db.delete(session).where(eq(session.token, token)).execute();
        await waiting(1);
        const request = open();
        await waiting(2);
        return { removal, request };
      });
      await late.removal;
      const response = await late.request;
      assert.equal(response.status, 401);
      assert.deepEqual(await row(), []);
    });
  } finally {
    await cleanUp();
    await close();
  }
  finish("session refresh");
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
