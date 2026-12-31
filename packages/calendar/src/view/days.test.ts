import assert from "node:assert/strict";
import { Temporal } from "@js-temporal/polyfill";
import { dayAt, dayStart, hourAt } from "./days";

// The numbers say what Temporal says, also around every kind of clock change:
// a skipped midnight (Santiago, Cairo), half an hour (Lord Howe), odd offsets
// (Kathmandu, Chatham) and a day that never was (Apia, 30 December 2011).
const DAY = 86_400_000;
let seed = 8012027;
const random = (below: number) => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return Math.floor((seed / 2_147_483_648) * below);
};
const zones = ["Europe/Prague", "America/Los_Angeles", "America/Santiago", "Africa/Cairo", "Australia/Lord_Howe", "Asia/Kathmandu", "Pacific/Chatham", "Pacific/Apia"];
const check = (instant: number, zone: string) => {
  const clock = Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(zone);
  const day = Date.UTC(clock.year, clock.month - 1, clock.day) / DAY;
  assert.equal(dayAt(instant, zone), day, `${zone} ${clock}`);
  assert.equal(hourAt(instant, zone), clock.hour, `${zone} ${clock}`);
  assert.equal(dayStart(day, zone), clock.toPlainDate().toZonedDateTime(zone).epochMilliseconds, `${zone} ${clock}`);
};
for (const zone of zones) {
  for (let round = 0; round < 300; round++) check(Date.UTC(2010, 0, 1) + random(7_300) * DAY + random(DAY), zone);
  let change = Temporal.Instant.from("2011-01-01T00:00Z").toZonedDateTimeISO(zone);
  for (let round = 0; round < 12; round++) {
    const next = change.getTimeZoneTransition("next");
    if (!next) break;
    for (const beside of [-DAY, -3_600_000, -1, 0, 1, 3_600_000, DAY]) check(next.epochMilliseconds + beside, zone);
    change = next;
  }
}
assert.throws(() => dayAt(Number.NaN, "Europe/Prague"), RangeError);

console.log("view days: ok");
