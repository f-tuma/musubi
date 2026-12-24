import type { SQLiteDatabase } from "expo-sqlite";

/**
 * How unsent changes lie in their file, tables and contents alike. The file
 * names its form in `user_version`, and phones keep files of every form that
 * was ever released.
 *
 * To change the form (a column, a field of a stored change, of an event or of a
 * task), change `TABLES` and add the step that brings the form before it here,
 * and record a sample of the new one beside the older ones in `samples/`.
 */
export const TABLES = `
  CREATE TABLE IF NOT EXISTS installation (key TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS change (
    owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
    email TEXT NOT NULL, waiting INTEGER NOT NULL, content TEXT NOT NULL,
    PRIMARY KEY (owner, kind, id)
  );
  CREATE TABLE IF NOT EXISTS server_time (owner TEXT PRIMARY KEY NOT NULL, at TEXT NOT NULL);
`;

/**
 * Brings a file from one form to the next, inside a transaction. Throws
 * `UnreadableChanges` when what is stored makes no sense; any other error means
 * that the phone could not do it now.
 */
export type Step = (database: SQLiteDatabase) => void;

/** The first brings form 1 to form 2, and so on. */
export const STEPS: readonly Step[] = [];

/** The stored changes are there and make no sense. They stay until the person decides. */
export class UnreadableChanges extends Error {}
