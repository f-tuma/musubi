import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/**
 * What of a phone outlives the app: its files and its secure store. Kept
 * outside the modules, so that a test can load the app anew (`vi.resetModules`)
 * and find the same phone. The files are real SQLite files.
 */
type Phone = { beforeWrite?: (sql: string, params: readonly SQLInputValue[]) => void; directory: string; handles: Set<DatabaseSync>; locked: boolean; secure: Map<string, string>; secureOptions: Map<string, unknown> };

const KEY = Symbol.for("musubi.test.phone");
const holder = globalThis as unknown as Record<symbol, Phone | undefined>;

function phone(): Phone {
  if (!holder[KEY]) {
    const created: Phone = { directory: mkdtempSync(path.join(tmpdir(), "musubi-phone-")), handles: new Set(), locked: false, secure: new Map(), secureOptions: new Map() };
    process.once("exit", () => rmSync(created.directory, { force: true, recursive: true }));
    holder[KEY] = created;
  }
  return holder[KEY];
}

const SQLITE_NOTADB = 26;
const fileOf = (name: string) => path.join(phone().directory, name);

/**
 * A process that ends loses nothing it wrote, so no test here needs the file to
 * outlive the machine too. Without this, every commit waits for the real disk,
 * for as long as whatever else runs on the machine keeps it busy.
 */
function openFile(name: string) {
  const database = new DatabaseSync(fileOf(name));
  try {
    database.exec("PRAGMA synchronous = OFF");
  } catch (error) {
    // Opening a file that is no database succeeds on a phone; the first statement of the app finds out.
    if ((error as { errcode?: number }).errcode !== SQLITE_NOTADB) { database.close(); throw error; }
  }
  return database;
}

export const disk = {
  /** The process is gone; whatever it had not written is too. */
  closeAll() {
    for (const handle of phone().handles) handle.close();
    phone().handles.clear();
  },
  /** Runs before a statement that writes; what it throws stops the statement. */
  beforeWrite(run?: (sql: string, params: readonly SQLInputValue[]) => void) { phone().beforeWrite = run; },
  exists: (name: string) => existsSync(fileOf(name)),
  /** From now on every open file is as large as the disk lets it be. */
  fill(full = true) {
    for (const handle of phone().handles) {
      const pages = full ? Object.values(handle.prepare("PRAGMA page_count").get()!)[0] : 1_000_000;
      handle.exec(`PRAGMA max_page_count = ${pages}`);
    }
  },
  /** Deletes a file behind the app's back. */
  lose: (name: string) => unlinkSync(fileOf(name)),
  /** Runs a whole script behind the app's back. */
  run(name: string, script: string) {
    const database = openFile(name);
    try {
      database.exec(script);
    } finally {
      database.close();
    }
  },
  /** Reads or changes a file behind the app's back. */
  sql(name: string, statement: string, ...params: SQLInputValue[]) {
    const database = openFile(name);
    try {
      return database.prepare(statement).all(...params);
    } finally {
      database.close();
    }
  },
  write: (name: string, content: string) => writeFileSync(fileOf(name), content),
};

export const secure = {
  /** Before the first unlock after a restart of the phone. */
  lock(locked = true) { phone().locked = locked; },
  /** What a value was stored with, such as when it may be read. */
  optionsOf: (key: string) => phone().secureOptions.get(key),
  values: () => phone().secure,
};

export function wipePhone() {
  disk.closeAll();
  secure.lock(false);
  phone().secure.clear();
  rmSync(phone().directory, { force: true, recursive: true });
  holder[KEY] = undefined;
}

/** `expo-secure-store` on that phone. */
export function secureStorePlatform() {
  const get = (key: string) => {
    if (phone().locked) throw new Error("User interaction is not allowed.");
    return phone().secure.get(key) ?? null;
  };
  const set = (key: string, value: string, options?: unknown) => {
    if (phone().locked) throw new Error("User interaction is not allowed.");
    phone().secure.set(key, value);
    phone().secureOptions.set(key, options);
  };
  return {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 3,
    deleteItemAsync: async (key: string) => { phone().secure.delete(key); },
    getItem: get,
    getItemAsync: async (key: string) => get(key),
    setItem: set,
    setItemAsync: async (key: string, value: string, options?: unknown) => set(key, value, options),
  };
}

/** The part of `expo-sqlite` that the file of unsent changes uses. */
export function sqliteFilesPlatform() {
  return {
    deleteDatabaseSync(name: string) {
      if (!existsSync(fileOf(name))) throw new Error(`Database '${name}' not found`);
      unlinkSync(fileOf(name));
    },
    openDatabaseSync(name: string) {
      const database = openFile(name);
      phone().handles.add(database);
      return {
        closeSync() { database.close(); phone().handles.delete(database); },
        execSync: (sql: string) => database.exec(sql),
        getAllSync: (sql: string, ...params: SQLInputValue[]) => database.prepare(sql).all(...params),
        getFirstSync: (sql: string, ...params: SQLInputValue[]) => database.prepare(sql).get(...params) ?? null,
        runSync(sql: string, ...params: SQLInputValue[]) {
          phone().beforeWrite?.(sql, params);
          return database.prepare(sql).run(...params);
        },
        withTransactionSync(task: () => void) {
          database.exec("BEGIN");
          try {
            task();
            database.exec("COMMIT");
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        },
      };
    },
  };
}
