type Row = Record<string, unknown> & { id: string; revision: number };
type Init = { body?: string; headers?: Record<string, string>; method?: string; onError?: (context: { response: Response }) => void };
type Reply = { data: unknown; error: Record<string, unknown> | null };
export type Seen = Readonly<{ body: any; key?: string; method: string; user?: string }>;

const failed = (status: number, error: object = {}): Reply => ({ data: null, error: { error: "Refused", status, ...error } });
const ok = (data: unknown): Reply => ({ data, error: null });

/**
 * The write contract of the API at the transport: revisions decide about
 * conflicts, a new item is known by its ID, and a key is remembered with its
 * body. `remembersKeys: false` is a server from before the keys.
 */
export function changesServer(kind: "event" | "task") {
  const receipts = new Map<string, { body: string; reply: Reply }>();
  const gone = new Set<string>();
  const server = {
    /** What happens to the next requests instead of a plain answer. */
    next: [] as ((run: () => Reply) => Reply | Promise<Reply>)[],
    remembersKeys: true,
    rows: new Map<string, Row>(),
    /** Every write that reached the server, in order. */
    seen: [] as Seen[],
    /** How often a write changed something. */
    writes: 0,
    fetch,
    /** Somebody else's change. */
    change(id: string, patch: object) {
      const row = server.rows.get(id)!;
      server.rows.set(id, { ...row, ...patch, revision: row.revision + 1 });
    },
    remove(id: string) { server.rows.delete(id); gone.add(id); },
    reset() {
      receipts.clear(); gone.clear(); server.rows.clear();
      server.next = []; server.seen = []; server.writes = 0; server.remembersKeys = true;
    },
  };

  const copy = (value: unknown) => JSON.parse(JSON.stringify(value));
  const saved = (row: Row) => ok(kind === "task" ? { localCommitted: true, task: copy(row) } : copy(row));
  const conflict = (row: Row) => failed(409, {
    code: kind === "task" ? "task-source-changed" : "event-revision-conflict", current: copy(row), localCommitted: false,
  });

  function write(id: string, method: string, body: any): Reply {
    const row = server.rows.get(id);
    if (method === "POST") {
      if (gone.has(id)) return failed(409, { code: `${kind}-create-no-longer-active`, localCommitted: true });
      if (row) return saved(row);
      const { event, time: _time, ...item } = body;
      server.rows.set(id, { ...(kind === "task" ? { creatorID: "me" } : {}), ...(event ?? item), revision: 1 });
    } else {
      if (!row) return failed(404);
      if (row.revision !== body.expectedRevision) return conflict(row);
      if (method === "DELETE") {
        server.remove(id);
        server.writes += 1;
        return ok({ calendars: [], id, localCommitted: true, removed: true, revision: row.revision + 1, task: null });
      }
      server.rows.set(id, { ...row, ...body.patch, revision: row.revision + 1 });
    }
    server.writes += 1;
    return saved(server.rows.get(id)!);
  }

  async function fetch(url: string, init: Init = {}): Promise<Reply> {
    const { method = "GET", headers = {} } = init;
    const last = decodeURIComponent(url.split("/").at(-1)!);
    if (method === "GET") return server.rows.has(last) ? ok(copy(server.rows.get(last))) : failed(404);
    const body = JSON.parse(init.body!);
    const key = headers["Idempotency-Key"];
    server.seen.push({ body, key, method, user: headers["x-musubi-expected-user"] });
    function run(): Reply {
      const receipt = server.remembersKeys && key ? receipts.get(key) : undefined;
      if (receipt) return receipt.body === init.body ? receipt.reply : failed(409, { code: `${kind}-mutation-duplicate`, localCommitted: false });
      const reply = write(body.id ?? body.event?.id ?? last, method, body);
      if (key && !reply.error) receipts.set(key, { body: init.body!, reply });
      return reply;
    }
    const fault = server.next.shift();
    const reply = await (fault ? fault(run) : run());
    if (reply.error) {
      const { date, retryAfter: wait } = reply.error;
      const headers: Record<string, string> = {
        ...(wait === undefined ? {} : { "Retry-After": String(wait) }),
        ...(typeof date === "string" ? { Date: date } : {}),
      };
      init.onError?.({ response: new Response(null, { headers, status: 503 }) });
    }
    return reply;
  }
  return server;
}

/** The request did not arrive. */
export const lostBefore = () => { throw new TypeError("Network request failed"); };
/** It was saved, but the answer did not arrive. */
export const lostAfter = (run: () => Reply) => { run(); throw new TypeError("Network request failed"); };
/** `retryAfter` is sent as the `Retry-After` header and `date` as `Date`. */
export const refuse = (status: number, error: object = {}) => () => failed(status, error);

/** Answers only when the test says so. */
export function held() {
  const gate = Promise.withResolvers<void>();
  return { fault: async (run: () => Reply) => { await gate.promise; return run(); }, release: () => gate.resolve() };
}
