import * as SecureStore from "expo-secure-store";
import { deleteDatabaseSync, openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";
import { uuidv7 } from "uuidv7";
import { STEPS, TABLES, UnreadableChanges } from "./changesFormat";

/**
 * The unsent changes of everybody who uses this phone, apart from the cache,
 * which is emptied with the account and may be rebuilt at any time.
 *
 * The file belongs to one installation: its key is in the secure store, which
 * neither a backup nor a new phone takes over. A file with another key holds
 * changes that may have been sent long ago, so it is never read out.
 */
const FILE = "changes.db";
const FORMAT = STEPS.length + 1;
const KEY = "musubi.changes.installation";
const HERE: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

export type FileProblem =
  /** From a backup, or from another phone. */
  | "backup"
  /** Stored by a newer version of the app. */
  | "newer"
  | "unreadable";

type Opened = Readonly<{
  /** False until the file has its tables and the key of this installation. */
  bound: boolean;
  database?: SQLiteDatabase;
  problem?: FileProblem;
}>;

/** Whose changes wait here, and how many. */
export type Waiting = Readonly<{ count: number; email: string; owner: string }>;
/** One change; `position` orders those of one kind. */
export type ChangeRow = Readonly<{ content: string; id: string; position: number; waiting: boolean }>;
/** Whose changes, and to what. */
type Queue = Readonly<{ email: string; kind: string; owner: string }>;

let opened: Opened | undefined;

/** Throws while the phone is locked: the key is then unknown, not lost. So it does when an older file cannot be brought up now. */
function open(): Opened {
  opened ??= examine(SecureStore.getItem(KEY, HERE));
  return opened;
}

function examine(key: string | null): Opened {
  let database: SQLiteDatabase | undefined;
  try {
    database = openDatabaseSync(FILE);
    const version = number(database, "PRAGMA user_version");
    if (version > FORMAT) return { bound: true, database, problem: "newer" };
    if (version === 0) {
      const empty = number(database, "SELECT count(*) FROM sqlite_master") === 0;
      return empty ? { bound: false, database } : { bound: true, database, problem: "unreadable" };
    }
    if (version < FORMAT) bringUp(database, version);
    const row = database.getFirstSync<{ key: string }>("SELECT key FROM installation");
    if (!row) return { bound: true, database, problem: "unreadable" };
    if (row.key === key) return { bound: true, database };
    // Nothing in it can be sent twice.
    if (number(database, "SELECT count(*) FROM change") === 0) return { bound: false, database };
    return { bound: true, database, problem: "backup" };
  } catch (error) {
    if (error instanceof NotNow) {
      database?.closeSync();
      throw error;
    }
    console.error("The file of unsent changes could not be read:", error);
    return { bound: true, database, problem: "unreadable" };
  }
}

/** The file is whole, and still of the older form; a later try may do it. */
class NotNow extends Error {}

/** One form after the other; all of them, or none. */
function bringUp(database: SQLiteDatabase, version: number) {
  try {
    database.withTransactionSync(() => {
      for (const step of STEPS.slice(version - 1)) step(database);
      database.execSync(`PRAGMA user_version = ${FORMAT}`);
    });
  } catch (cause) {
    if (cause instanceof UnreadableChanges) throw cause;
    throw new NotNow("The file of unsent changes could not be brought up to date.", { cause });
  }
}

function number(database: SQLiteDatabase, sql: string) {
  return Number(Object.values(database.getFirstSync<Record<string, number>>(sql)!)[0]);
}

/** Where to write. Throws when there is nowhere. */
function writable(): SQLiteDatabase {
  const { bound, database, problem } = open();
  if (problem || !database) throw new Error(`The file of unsent changes is not in use: ${problem}.`);
  if (bound) return database;
  let key = SecureStore.getItem(KEY, HERE);
  if (!key) {
    key = uuidv7();
    // First: a file whose key was never stored would pass for a backup.
    SecureStore.setItem(KEY, key, HERE);
  }
  const mine = key;
  database.withTransactionSync(() => {
    database.execSync(`${TABLES}
      DELETE FROM installation;
      PRAGMA user_version = ${FORMAT};
    `);
    database.runSync("INSERT INTO installation (key) VALUES (?)", mine);
  });
  opened = { bound: true, database };
  return database;
}

/** The file when it has something to read. */
function readable(): SQLiteDatabase | undefined {
  const { bound, database, problem } = open();
  return bound && !problem ? database : undefined;
}

/** In the order in which they were made. */
export function readChanges(owner: string, kind: string): Omit<ChangeRow, "waiting">[] {
  return readable()?.getAllSync<Omit<ChangeRow, "waiting">>(
    "SELECT id, position, content FROM change WHERE owner = ? AND kind = ? ORDER BY position", owner, kind,
  ) ?? [];
}

/** When this returns, all of it is on the disk; when it throws, none of it. */
export function writeChanges({ email, kind, owner }: Queue, changed: readonly ChangeRow[], gone: readonly string[]) {
  const database = writable();
  database.withTransactionSync(() => {
    for (const { content, id, position, waiting } of changed) {
      database.runSync(
        "INSERT OR REPLACE INTO change (owner, kind, id, position, email, waiting, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
        owner, kind, id, position, email, waiting ? 1 : 0, content,
      );
    }
    for (const id of gone) database.runSync("DELETE FROM change WHERE owner = ? AND kind = ? AND id = ?", owner, kind, id);
  });
}

export function deleteChanges(owner: string, kind: string) {
  readable()?.runSync("DELETE FROM change WHERE owner = ? AND kind = ?", owner, kind);
}

/** Everything that this phone holds for somebody. */
export function deleteOwner(owner: string) {
  const database = readable();
  database?.withTransactionSync(() => {
    database.runSync("DELETE FROM change WHERE owner = ?", owner);
    database.runSync("DELETE FROM server_time WHERE owner = ?", owner);
  });
}

export function waitingOwners(): Waiting[] {
  return readable()?.getAllSync<Waiting>(
    "SELECT owner, max(email) AS email, sum(waiting) AS count FROM change GROUP BY owner ORDER BY email",
  ) ?? [];
}

/** The newest time that the server of this person is known to have named. */
export function readServerTime(owner: string): string | null {
  return readable()?.getFirstSync<{ at: string }>("SELECT at FROM server_time WHERE owner = ?", owner)?.at ?? null;
}

export function writeServerTime(owner: string, at: string) {
  writable().runSync("INSERT OR REPLACE INTO server_time (owner, at) VALUES (?, ?)", owner, at);
}

/** Why the whole file is not in use, and what it says about its content. */
export function fileProblem(): { count: number | null; emails: string[]; problem: FileProblem } | null {
  const { database, problem } = open();
  if (!problem) return null;
  if (problem !== "backup") return { count: null, emails: [], problem };
  const rows = database!.getAllSync<{ count: number; email: string }>("SELECT email, sum(waiting) AS count FROM change GROUP BY email ORDER BY email");
  return { count: rows.reduce((sum, row) => sum + row.count, 0), emails: rows.map((row) => row.email), problem };
}

/** Looks at a file with a problem again: a disk error may have passed. */
export function reopenFile() {
  if (!opened?.problem) return;
  opened.database?.closeSync();
  opened = undefined;
}

/** Only when the person said so. */
export function discardFile() {
  opened?.database?.closeSync();
  opened = undefined;
  deleteDatabaseSync(FILE);
}
