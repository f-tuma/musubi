import assert from "node:assert/strict";
import { EventSchema, isRecurrenceRuleLine, recurrenceLines, recurrenceRuleValue, type Event, type EventTimeEdit } from "@musubi/types";
import { expandRecurringEvents } from "./recurrence";
import { resolveEventTimeEdit } from "./time-edit";
import { planEventScope } from "./scope-plan";
import { parseRRule, splitRecurrence } from "./rrule-editor";
import { allDayExclusionDates } from "./exdate-restoration";
import { assertCaldavUTCDraft } from "./caldav-series-zone";

// RFC 5545 fixes no order of the parts of a rule: none may assume FREQ first.
const permutations = <T>(items: T[]): T[][] => items.length <= 1 ? [items] : items.flatMap((item, index) =>
  permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
const forms = (parts: string[]) => permutations(parts).flatMap(order => [order.join(";"), "RRULE:" + order.join(";")]);

for (const line of forms(["FREQ=DAILY", "UNTIL=20261030T080000Z", "INTERVAL=1", "X-FOO=bar"])) assert.ok(isRecurrenceRuleLine(line), line);
// Finding a rule is generous: empty parts, any case of the name or the parts.
for (const line of ["RRULE:FREQ=DAILY;COUNT=4;", "FREQ=DAILY;;COUNT=4", "RRULE:FREQ=DAILY;COUNT=4;=undefined", "rrule:freq=daily;count=4", "RRULE:COUNT=4;FREQ=DAILY "]) assert.ok(isRecurrenceRuleLine(line), line);
assert.equal(recurrenceRuleValue("RRULE:FREQ=DAILY;COUNT=4;=undefined"), "FREQ=DAILY;COUNT=4;");
assert.deepEqual(recurrenceLines("RRULE:COUNT=4;\n FREQ=DAILY\r\nEXDATE:20261020T070000Z\n"), ["RRULE:COUNT=4;FREQ=DAILY", "EXDATE:20261020T070000Z"]);
for (const line of ["", "RRULE:", "INTERVAL=1;UNTIL=20261030T080000Z", "EXDATE:20261020T070000Z", "RDATE;VALUE=DATE:20261020", "RRULE;X-P=1:FREQ=DAILY", "FREQ=DAILY\nEXDATE:20261020T070000Z", "EXRULE:FREQ=WEEKLY", "X-FOO:FREQ=DAILY", "XFREQ=DAILY", " FREQ=DAILY", "FREQ"])
  assert.equal(isRecurrenceRuleLine(line), false, line);

const zoned = (startLocal: string): EventTimeEdit => ({ kind: "zoned", timeZone: "Europe/Prague", startLocal, endLocal: startLocal.replace(/T(\d\d)/, (_, h: string) => `T${String(Number(h) + 1).padStart(2, "0")}`) });
const series = (recurrence: string): Event => EventSchema.parse({ id: "00000000-0000-4000-8000-000000000001", revision: 4, creatorID: "owner", organizer: "", title: "Standup", color: "#7A8BA3",
  calendars: ["00000000-0000-4000-8000-000000000010"], isCanceled: false, recurrence, ...resolveEventTimeEdit(zoned("2026-10-19T09:00:00")) });
const starts = (events: Event[]) => expandRecurringEvents(events, new Date("2026-10-01T00:00Z"), new Date("2026-12-01T00:00Z"), { consumerTimeZone: "UTC" }).map(event => event.start.toISOString());
const operationID = "00000000-0000-4000-8000-000000000020", newID = () => "00000000-0000-4000-8000-000000000002";
const apply = (master: Event, plan: ReturnType<typeof planEventScope>) => [...new Map([master, ...plan.updates, ...plan.creates].map(event => [event.id, event])).values()];

for (const rule of forms(["FREQ=DAILY", "UNTIL=20261030T080000Z", "INTERVAL=1", "WKST=MO"])) {
  const master = series(rule);
  const before = starts([master]);
  assert.equal(before.length, 12, rule);
  // A later time keeps the last occurrence: UNTIL moves in its own place.
  const moved = planEventScope(master, [], { operationID, expectedRevision: 4, scope: "series", action: "update", patch: {}, time: zoned("2026-10-19T10:00:00") }, newID);
  assert.equal(moved.updates[0]!.recurrence, rule.replace("UNTIL=20261030T080000Z", "UNTIL=20261030T090000Z"), rule);
  assert.equal(starts(apply(master, moved)).length, 12, rule);
  // This and following keeps every remaining occurrence too.
  const following = planEventScope(master, [], { operationID, expectedRevision: 4, scope: "following", action: "update", patch: {}, originalStart: { kind: "instant", value: "2026-10-26T08:00:00.000Z" }, expectedOccurrenceRevision: null, time: zoned("2026-10-26T10:00:00") }, newID);
  assert.equal(starts(apply(master, following)).length, 12, rule);
  assert.equal(following.creates[0]!.recurrence!.includes("UNTIL=20261030T090000Z"), true, rule);
  // The editor finds the rule and its presets whatever the order.
  assert.equal(splitRecurrence(rule + "\nEXDATE:20261020T070000Z").rrule, rule.replace(/^RRULE:/, ""));
}
for (const rule of forms(["FREQ=WEEKLY", "BYDAY=MO"])) assert.equal(parseRRule(rule), "weekly", rule);

for (const rule of forms(["FREQ=DAILY", "COUNT=4"])) assert.deepEqual(allDayExclusionDates(`${rule}\nEXDATE;VALUE=DATE:20260329`), ["2026-03-29"], rule);

for (const rule of forms(["FREQ=DAILY", "COUNT=4"]))
  assert.doesNotThrow(() => assertCaldavUTCDraft(series(rule), { kind: "zoned", timeZone: "UTC", startLocal: "2026-10-19T09:00:00", endLocal: "2026-10-19T10:00:00" }), rule);

// An unknown part is refused, never a series that silently loses its end.
for (const rule of forms(["FREQ=DAILY", "UNTIL=20261030T080000Z", "X-FOO=bar"]))
  assert.throws(() => planEventScope(series(rule), [], { operationID, expectedRevision: 4, scope: "series", action: "update", patch: {}, time: zoned("2026-10-19T10:00:00") }, newID), rule);

console.log("Recurrence rules in any part order: found, expanded, moved, split and edited; unknown parts refused: OK");
