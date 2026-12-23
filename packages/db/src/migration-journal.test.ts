import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

// drizzle-kit migrate applies a migration only when its journal "when" is
// above the newest one the database has applied, so a migration merged with
// an older "when" than one already on main is silently never run.
const drizzle = new URL("../drizzle/", import.meta.url);
const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", drizzle), "utf8")) as {
  entries: { idx: number; when: number; tag: string }[];
};
journal.entries.forEach((entry, index) => {
  assert.equal(entry.idx, index, `${entry.tag}: journal entries are numbered in order`);
  assert.ok(existsSync(new URL(`${entry.tag}.sql`, drizzle)), `${entry.tag}: the journal names an existing migration`);
  const previous = journal.entries[index - 1];
  if (previous) assert.ok(entry.when > previous.when, `${entry.tag}: its "when" ${entry.when} must be above ${previous.tag}'s ${previous.when}`);
});
console.log("migration journal test: OK");
