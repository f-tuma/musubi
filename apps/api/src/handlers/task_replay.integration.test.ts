import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import express from "express";
import { and, eq, sql } from "drizzle-orm";
import {
  calendarMembers, createCalendar, db, getTaskSnapshot, replaceMemberToken, taskMutations, tasks, user,
} from "@musubi/db";
import {
  CLIENT_VERSION_HEADER, PRODUCT_VERSION, TaskDeleteResponseSchema, TaskMutationResponseSchema,
} from "@musubi/types";
import { issueMemberToken } from "../federation_tokens";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { registerTaskRoutes } from "../task_routes";

const CRASH = "crash-before-answer";

/** The production routes behind HTTP. With `crash`, the process kills itself at
 * the moment a successful answer would leave: the change is committed and
 * nobody hears about it. */
async function serve(crash = false) {
  const app = express();
  app.use(express.json());
  if (crash) app.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode < 300) process.kill(process.pid, "SIGKILL");
      return json(body);
    };
    next();
  });
  registerTaskRoutes(app);
  app.use(middlewareErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server };
}

async function person(name: string) {
  const id = `${name}-${randomUUID()}`;
  const token = issueMemberToken();
  await db.insert(user).values({ id, name: id, email: `${id}@federated.invalid`, isExternal: true });
  await replaceMemberToken(id, token.tokenHash);
  return { id, token: token.raw };
}
type Person = Awaited<ReturnType<typeof person>>;

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Requires a disposable test database");
  const { origin, server } = await serve();
  const owner = await person("task-replay-owner");
  const other = await person("task-replay-other");
  const calendar = (name: string) => createCalendar({ creatorID: owner.id, name, color: "#112233" });
  const home = await calendar("Home"), mirror = await calendar("Mirror");
  for (const calendarID of [home.id, mirror.id])
    await db.insert(calendarMembers).values({ calendarID, userID: other.id, role: "editor" });

  type Sender = { key?: string; as?: Person; to?: string };
  const send = async (method: string, id: string, body: unknown, { key, as = owner, to = origin }: Sender = {}) => {
    const response = await fetch(`${to}/api/v1/task-mutations${id && `/${id}`}`, {
      method,
      headers: {
        authorization: `Bearer ${as.token}`, "content-type": "application/json",
        [CLIENT_VERSION_HEADER]: PRODUCT_VERSION, ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const draft = (title = "Original") => ({ id: randomUUID(), calendarID: home.id, title });
  const task = async () => {
    const body = draft();
    assert.equal((await send("POST", "", body)).status, 201);
    return body.id;
  };
  const rename = (title: string, expectedRevision = 1) => ({ expectedRevision, patch: { title } });
  const receipts = (key: string) => db.select().from(taskMutations).where(eq(taskMutations.mutationID, key));
  const revision = async (id: string) => (await getTaskSnapshot(id))?.revision;

  /** Both requests pass the first receipt lookup before either may write: they
   * meet on the key's own lock, which this holds until both wait for it. */
  async function together(key: string, request: () => ReturnType<typeof send>) {
    let release!: () => void, locked!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const lock = sql`hashtextextended(${JSON.stringify(["musubi:task-mutation", owner.id, key])}, 0)`;
    const holder = db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(${lock})`);
      locked();
      await released;
    });
    await ready;
    const answers = Promise.all([request(), request()]);
    const waiting = async () => Number((await db.execute(sql`select count(*) as n from pg_locks
      where locktype = 'advisory' and not granted
        and ((classid::bigint << 32) | objid::bigint) = ${lock}`)).rows[0].n);
    try {
      const deadline = Date.now() + 10_000;
      while (await waiting() < 2) assert(Date.now() < deadline, "both requests must reach the key's lock");
    } finally { release(); await holder; }
    return answers;
  }

  /** Runs `between` when the next request has looked for the key's receipt and
   * found none, before it learns that and reads the task. */
  function afterReceiptLookup(key: string, between: () => Promise<unknown>) {
    const pool = db.$client, query = pool.query;
    pool.query = (async (...args: unknown[]) => {
      const result = await Reflect.apply(query, pool, args);
      if (!JSON.stringify(args).includes(key)) return result;
      pool.query = query;
      await between();
      return result;
    }) as typeof query;
    return () => assert.equal(pool.query, query, "the lookup was met");
  }

  const cases: Record<string, () => Promise<void>> = {
    async "a new task sent twice exists once, by key and by its own ID"() {
      for (const key of [randomUUID(), undefined]) {
        const body = { ...draft("Once"), status: "completed" };
        const first = await send("POST", "", body, { key });
        assert.equal(first.status, 201, JSON.stringify(first.body));
        TaskMutationResponseSchema.parse(first.body);
        assert.deepEqual(await send("POST", "", body, { key }), first);
        assert.equal(await db.$count(tasks, eq(tasks.id, body.id)), 1);
      }
    },
    async "an edit sent twice is saved once, as a patch and as a whole draft"() {
      const id = await task();
      const whole = { calendarID: home.id, title: "Whole", status: "completed", expectedRevision: 2 };
      for (const [method, body, saved] of [["PATCH", rename("Once"), 2], ["PUT", whole, 3]] as const) {
        const key = randomUUID();
        const first = await send(method, id, body, { key });
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.deepEqual(await send(method, id, body, { key }), first);
        assert.equal(await revision(id), saved);
      }
    },
    async "a delete and an unlink sent twice are answered the same"() {
      const id = await task();
      assert.equal((await send("POST", `${id}/link`, { calendarID: mirror.id, expectedRevision: 1 })).status, 200);
      for (const [body, removed] of [
        [{ expectedRevision: 2, unlinkCalendarID: mirror.id }, false], [{ expectedRevision: 3 }, true],
      ] as const) {
        const key = randomUUID();
        const first = await send("DELETE", id, body, { key });
        assert.equal(TaskDeleteResponseSchema.parse(first.body).removed, removed);
        assert.deepEqual(await send("DELETE", id, body, { key }), first);
      }
      assert.equal(await revision(id), 4);
    },
    async "a key keeps its one meaning"() {
      const id = await task(), second = await task(), key = randomUUID();
      await send("PATCH", id, rename("Mine"), { key });
      for (const reused of [
        await send("PATCH", id, rename("Else"), { key }),
        await send("PATCH", second, rename("Mine"), { key }),
        await send("DELETE", id, { expectedRevision: 2 }, { key }),
        await send("POST", "", draft("Mine"), { key }),
      ]) {
        assert.equal(reused.status, 409);
        assert.equal(reused.body.code, "task-mutation-duplicate");
        assert.equal(reused.body.localCommitted, false);
      }
      assert.equal(await revision(id), 2);
      assert.equal(await revision(second), 1);
      const theirs = await send("PATCH", id, rename("Theirs", 2), { key, as: other });
      assert.equal(theirs.body.task.title, "Theirs", "a key belongs to its actor");
    },
    async "a task ID that is taken is not answered as someone's new task"() {
      const body = draft("Secret");
      await send("POST", "", body);
      const stolen = await send("POST", "", body, { as: other });
      assert.equal(stolen.status, 409);
      assert.equal(JSON.stringify(stolen.body).includes("Secret"), false);
      assert.equal((await send("POST", "", { ...body, title: "Changed" })).status, 409);
    },
    async "a change saved before repeats were answered stays a duplicate"() {
      const id = await task(), key = randomUUID();
      await send("PATCH", id, rename("Old server"), { key });
      await db.update(taskMutations).set({ fingerprint: null }).where(eq(taskMutations.mutationID, key));
      const again = await send("PATCH", id, rename("Old server"), { key });
      assert.deepEqual([again.status, again.body.code], [409, "task-mutation-duplicate"]);
    },
    async "a stale change saves nothing and brings the task as it is now"() {
      const id = await task(), key = randomUUID();
      await send("PATCH", id, rename("Newer"), { as: other });
      for (const [method, body] of [["PATCH", rename("Stale")], ["DELETE", { expectedRevision: 1 }]] as const) {
        const stale = await send(method, id, body, { key });
        assert.deepEqual([stale.status, stale.body.code, stale.body.localCommitted], [409, "task-source-changed", false]);
        assert.deepEqual([stale.body.current.title, stale.body.current.revision], ["Newer", 2]);
      }
      assert.deepEqual(await receipts(key), []);
      assert.equal((await send("PATCH", id, rename("Fresh", 2), { key })).status, 200, "a refused key can still be used");
    },
    async "an edit without a key behaves as before"() {
      const id = await task();
      assert.equal((await send("PATCH", id, rename("Plain"))).status, 200);
      const repeated = await send("PATCH", id, rename("Plain"));
      assert.deepEqual([repeated.status, repeated.body.localCommitted], [409, false]);
    },
    async "a repeat after later changes shows the task as it is now"() {
      const id = await task(), key = randomUUID();
      await send("PATCH", id, rename("Mine"), { key });
      await send("PATCH", id, rename("Newer", 2), { as: other });
      const again = await send("PATCH", id, rename("Mine"), { key });
      assert.deepEqual([again.status, again.body.task.revision, again.body.task.title], [200, 3, "Newer"]);
      await send("DELETE", id, { expectedRevision: 3 });
      const gone = await send("PATCH", id, rename("Mine"), { key });
      assert.deepEqual([gone.status, gone.body.localCommitted, gone.body.task], [200, true, null]);
    },
    async "a repeat shows nothing to someone who lost access"() {
      const guest = await person("task-replay-guest");
      await db.insert(calendarMembers).values({ calendarID: home.id, userID: guest.id, role: "editor" });
      const id = await task(), key = randomUUID();
      assert.equal((await send("PATCH", id, rename("Guest"), { key, as: guest })).status, 200);
      await db.delete(calendarMembers).where(and(eq(calendarMembers.calendarID, home.id), eq(calendarMembers.userID, guest.id)));
      const again = await send("PATCH", id, rename("Guest"), { key, as: guest });
      assert.deepEqual([again.status, again.body.task], [200, null]);
      assert.equal(JSON.stringify(again.body).includes("Guest"), false);
    },
    async "two identical requests at once save one change"() {
      const edited = await task(), doomed = await task(), created = draft("Together");
      for (const [id, method, path, body, status, saved] of [
        [created.id, "POST", "", created, 201, 1],
        [edited, "PATCH", edited, rename("Together"), 200, 2],
        [doomed, "DELETE", doomed, { expectedRevision: 1 }, 200, 2],
      ] as const) {
        const key = randomUUID();
        const [one, two] = await together(key, () => send(method, path, body, { key }));
        assert.equal(one.status, status, JSON.stringify(one.body));
        assert.deepEqual(two, one);
        assert.equal(await revision(id), saved);
        assert.equal((await receipts(key)).length, 1);
      }
    },
    async "a repeat overtaken between its receipt lookup and its read is no conflict"() {
      const edited = await task(), doomed = await task();
      for (const [id, method, body] of [
        [edited, "PATCH", rename("Overtaken")], [doomed, "DELETE", { expectedRevision: 1 }],
      ] as const) {
        const key = randomUUID();
        let first: Awaited<ReturnType<typeof send>> | undefined;
        const met = afterReceiptLookup(key, async () => { first = await send(method, id, body, { key }); });
        const overtaken = await send(method, id, body, { key });
        met();
        assert.equal(first?.status, 200, JSON.stringify(first?.body));
        assert.deepEqual(overtaken, first);
        assert.equal(await revision(id), 2);
        assert.equal((await receipts(key)).length, 1);
      }
    },
    async "a crash after saving and before answering loses nothing"() {
      const edited = await task(), doomed = await task(), created = draft("Survived");
      for (const [id, method, path, body, saved] of [
        [created.id, "POST", "", created, 1],
        [edited, "PATCH", edited, rename("Survived"), 2],
        [doomed, "DELETE", doomed, { expectedRevision: 1 }, 2],
      ] as const) {
        const key = randomUUID();
        const child = fork(fileURLToPath(import.meta.url), [CRASH], { execArgv: process.execArgv });
        const exited = once(child, "exit");
        const [to] = await once(child, "message") as [string];
        await assert.rejects(() => send(method, path, body, { key, to }), "the answer is lost");
        assert.equal((await exited)[1], "SIGKILL");
        assert.equal(await revision(id), saved, "the change was saved");
        const again = await send(method, path, body, { key });
        assert(again.status < 300 && again.body.localCommitted, JSON.stringify(again.body));
        assert.equal(await revision(id), saved, "and is not saved again");
      }
    },
  };
  try {
    for (const [name, run] of Object.entries(cases)) {
      await run();
      console.log(`Task replay: ${name}: PASS`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function crashingServer() {
  process.send!((await serve(true)).origin);
}

(process.argv[2] === CRASH ? crashingServer() : main().then(() => process.exit(0)))
  .catch(error => { console.error(error); process.exit(1); });
