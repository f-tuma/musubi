import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

/** Brings an empty database to the schema that ends with the migration `last`. */
export async function migrateUpTo(pool: pg.Pool, last: string) {
  const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
  const journal = JSON.parse(await readFile(resolve(migrations, "meta/_journal.json"), "utf8"));
  const end = journal.entries.findIndex((entry: { tag: string }) => entry.tag === last);
  assert.notEqual(end, -1, `no migration ${last}`);
  const entries = journal.entries.slice(0, end + 1);
  const directory = await mkdtemp(resolve(tmpdir(), "musubi-migrations-"));
  try {
    await mkdir(resolve(directory, "meta"));
    await writeFile(resolve(directory, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) await copyFile(resolve(migrations, `${tag}.sql`), resolve(directory, `${tag}.sql`));
    await migrate(drizzle(pool), { migrationsFolder: directory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
