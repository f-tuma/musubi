import { eq } from "drizzle-orm";
import type { setUp } from "./social_account.fixture";

const GOOGLE_REVOKE = "https://oauth2.googleapis.com/revoke";
/** Longer than a withdrawal may take (8 s), so a record that is late is a record that never comes. */
const RECORD_WAIT_MS = 12_000;

type Server = Awaited<ReturnType<typeof setUp>>;
type Record_ = { event: string } & Record<string, unknown>;

/**
 * A withdrawal behind a request is seen from outside in two places: what
 * Google's revocation endpoint is asked, and the server's log records. This
 * puts itself in front of both until `stop`.
 *
 * `next` waits for a record that was not handed out yet. The wait is bounded:
 * a withdrawal that never happens fails the check that waits for it, instead
 * of ending the process quietly once nothing else is left to do.
 */
export async function watchWithdrawals({ db, tables: t }: Pick<Server, "db" | "tables">) {
  const { logger } = await import("@musubi/config");
  const { registerAccountDeletionWithdrawal } = await import("../provider_access");
  registerAccountDeletionWithdrawal();

  /** Each call to Google, with how many rows of the watched provider account existed then. */
  const revoked: { token: string | null; rowsLeft: number }[] = [];
  const watch: { accountId?: string; hold?: Promise<void> } = {};
  const fixtureFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input) !== GOOGLE_REVOKE) return fixtureFetch(input, init);
    const rowsLeft = watch.accountId === undefined ? -1
      : await db.$count(t.account, eq(t.account.accountId, watch.accountId));
    revoked.push({ token: new URLSearchParams(String(init?.body)).get("token"), rowsLeft });
    await watch.hold;
    return new Response(null, { status: 200 });
  }) as typeof fetch;

  const records: Record_[] = [];
  let handedOut = 0;
  let wake = () => {};
  const previousSink = logger.sink;
  logger.sink = (_level, event, fields) => {
    if (!event.startsWith("provider_access.")) return;
    records.push({ event, ...fields });
    wake();
  };

  async function next(event: string, matches: (record: Record_) => boolean = () => true) {
    let expire = () => {};
    const expired = new Promise<"expired">((resolve) => {
      const timer = setTimeout(() => resolve("expired"), RECORD_WAIT_MS);
      expire = () => clearTimeout(timer);
    });
    try {
      for (;;) {
        for (; handedOut < records.length; handedOut += 1) {
          const record = records[handedOut];
          if (record.event === event && matches(record)) {
            handedOut += 1;
            return record;
          }
        }
        const woken = new Promise<"woken">((resolve) => { wake = () => resolve("woken"); });
        if (await Promise.race([woken, expired]) === "expired") {
          throw new Error(`no ${event} record within ${RECORD_WAIT_MS / 1000} s; seen: ${JSON.stringify(records)}`);
        }
      }
    } finally {
      expire();
    }
  }

  return {
    revoked,
    records,
    next,
    /** Starts a scene: forgets what was seen and counts the rows of this provider account. */
    begin(accountId?: string) {
      revoked.length = 0;
      records.length = 0;
      handedOut = 0;
      watch.accountId = accountId;
      watch.hold = undefined;
    },
    /** Google does not answer until the returned function is called. */
    holdGoogle() {
      let release = () => {};
      watch.hold = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
    stop() {
      logger.sink = previousSink;
      globalThis.fetch = fixtureFetch;
    },
  };
}
