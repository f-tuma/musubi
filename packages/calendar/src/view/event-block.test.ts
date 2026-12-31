import assert from "node:assert/strict";
import {
  blockMarks,
  dayStripMarks,
  eventBlock,
  takesTime,
  timePhase,
  type BlockEvent,
  type EventBlock,
  type ViewerCalendars,
} from "./event-block";

const at = (hour: number, minute = 0) => new Date(Date.UTC(2027, 0, 6, hour, minute));
const NOW = at(11, 24).getTime();
const order = ["osobni", "rodina", "zdravi", "prace", "produkt", "svatky"];
const viewer = (off: string[] = [], profile: string[] | null = null): ViewerCalendars => ({
  order,
  shown: new Set((profile ?? order).filter(id => !off.includes(id))),
  profile: profile && new Set(profile),
  takesMyTime: new Set(["osobni", "rodina", "zdravi", "prace"]),
});
const event = (calendars: string[], over: Partial<BlockEvent> = {}): BlockEvent => ({
  start: at(12, 30), end: at(13, 30), isAllDay: false, isCanceled: false, calendars, originCalendarID: calendars[0], ...over,
});
const drawn = (block: EventBlock | null) => {
  assert.equal(block?.kind, "event");
  return block as Extract<EventBlock, { kind: "event" }>;
};

// Colour: home, then the first calendar that is on, then nothing.
const lunch = event(["osobni", "rodina"]);
assert.deepEqual(eventBlock(lunch, viewer(), NOW), {
  kind: "event", calendarID: "osobni", homeID: "osobni", otherIDs: ["rodina"],
  look: "certain", sign: null, phase: { is: "ahead" }, gradient: true,
});
const homeSecond = drawn(eventBlock(event(["rodina", "prace"], { originCalendarID: "prace" }), viewer(), NOW));
assert.deepEqual([homeSecond.calendarID, homeSecond.otherIDs], ["prace", ["rodina"]], "home, also below another calendar");
const homeOff = drawn(eventBlock(lunch, viewer(["osobni"]), NOW));
assert.deepEqual([homeOff.calendarID, homeOff.homeID, homeOff.otherIDs], ["rodina", "osobni", []]);
assert.equal(eventBlock(lunch, viewer(["osobni", "rodina"]), NOW), null, "all its calendars off");
const unseenHome = drawn(eventBlock(event(["prace", "rodina"], { originCalendarID: "eva" }), viewer(), NOW));
assert.deepEqual([unseenHome.calendarID, unseenHome.homeID, unseenHome.otherIDs], ["rodina", null, ["prace"]],
  "left column order decides, not the order in the event");
assert.equal(drawn(eventBlock(event(["rodina"], { originCalendarID: undefined }), viewer(), NOW)).calendarID, "rodina");
assert.deepEqual(drawn(eventBlock(event(["osobni", "osobni", "rodina"]), viewer(), NOW)).otherIDs, ["rodina"]);

// One sign, the decision before the cloud, and the cloud only after a second.
const sign = (facts: Parameters<typeof eventBlock>[3]) => drawn(eventBlock(lunch, viewer(), NOW, facts)).sign;
assert.equal(sign({ waitingSince: NOW - 1_000 }), null);
assert.equal(sign({ waitingSince: NOW - 1_001 }), "waiting");
assert.equal(sign({ waitingSince: NOW - 60_000, needsDecision: true }), "attention");

// Time: an event ends at its end, and a zero length one is never running.
assert.deepEqual(timePhase(NOW - 100, NOW + 100, NOW), { is: "running", elapsed: 0.5 });
assert.deepEqual(timePhase(NOW, NOW + 100, NOW), { is: "running", elapsed: 0 });
assert.deepEqual(timePhase(NOW - 100, NOW, NOW), { is: "past" });
assert.deepEqual(timePhase(NOW, NOW, NOW), { is: "past" });
assert.equal(drawn(eventBlock(event(["osobni"], { start: at(9), end: at(10) }), viewer(), NOW)).gradient, false);

// The gradient is for what I am going to, not for invitations or all-day bars.
const look = (over: Partial<BlockEvent>, facts?: Parameters<typeof eventBlock>[3]) => {
  const block = drawn(eventBlock(event(["osobni"], over), viewer(), NOW, facts));
  return [block.look, block.gradient];
};
assert.deepEqual(look({}, { answer: "unanswered" }), ["invitation", false]);
assert.deepEqual(look({}, { answer: "maybe" }), ["maybe", true]);
assert.deepEqual(look({ isCanceled: true }, { answer: "unanswered" }), ["cancelled", false]);
assert.deepEqual(look({ isAllDay: true }), ["certain", false]);
assert.equal(eventBlock(lunch, viewer(), NOW, { answer: "declined" }), null);

// Busy without details, and busy outside the profile.
assert.deepEqual(eventBlock(event(["produkt"]), viewer(), NOW, { privateBusy: true }), { kind: "busy", phase: { is: "ahead" } });
const family = viewer([], ["osobni", "rodina"]);
const outside = (over: Partial<BlockEvent>, calendars = ["prace"], facts = {}) => eventBlock(event(calendars, over), family, NOW, facts);
assert.deepEqual(outside({}), { kind: "outside-profile", phase: { is: "ahead" } });
assert.equal(outside({}, ["produkt"]), null, "does not take my time");
assert.equal(outside({}, ["produkt", "prace"])?.kind, "outside-profile", "one of its calendars does");
assert.equal(outside({ isAllDay: true }), null);
assert.equal(outside({ start: at(9), end: at(10) }), null, "past");
assert.equal(outside({}, ["prace"], { answer: "unanswered" }), null);
assert.equal(outside({}, ["prace"], { answer: "maybe" }), null, "uncertain");
assert.equal(outside({ isCanceled: true }), null);
assert.equal(eventBlock(event(["osobni"]), viewer(["osobni"], ["osobni", "rodina"]), NOW), null, "turned off inside the profile");
assert.equal(eventBlock(event(["prace"]), viewer(["prace"]), NOW), null, "no profiles");

// My time does not depend on what is on.
const mine = viewer().takesMyTime;
assert.equal(takesTime(event(["produkt", "prace"]), mine), true);
assert.equal(takesTime(event(["produkt"]), mine), false);
assert.equal(takesTime(event(["prace"]), mine, "maybe"), true);
assert.equal(takesTime(event(["prace"]), mine, "unanswered"), false);
assert.equal(takesTime(event(["prace"], { isAllDay: true }), mine), false);

// Shapes by width: 48 and 96 are the first widths with more.
const four = { calendarID: "a", otherIDs: ["b", "c", "d"] }, three = { calendarID: "a", otherIDs: ["b", "c"] };
assert.deepEqual(blockMarks(four, { width: 47.9 }), { first: null, others: [], more: 0 });
assert.deepEqual(blockMarks(four, { width: 48 }), { first: "a", others: [], more: 0 });
assert.deepEqual(blockMarks(four, { width: 95.9 }), { first: "a", others: [], more: 0 });
assert.deepEqual(blockMarks(four, { width: 96 }), { first: "a", others: ["b"], more: 2 });
assert.deepEqual(blockMarks(three, { width: 96 }), { first: "a", others: ["b", "c"], more: 0 });
assert.deepEqual(blockMarks(three, { width: 96, singleLine: true }), { first: "a", others: [], more: 2 });
assert.deepEqual(blockMarks({ calendarID: "a", otherIDs: ["b"] }, { width: 130, singleLine: true }), { first: "a", others: ["b"], more: 0 });
assert.deepEqual(blockMarks(four, "phone-week"), { first: "a", others: [], more: 0 });

// The strip counts an event once, by its own calendar.
const strip = (...ids: string[][]) => dayStripMarks(ids.map(list => eventBlock(event(list), viewer(), NOW)), order);
assert.deepEqual(strip(["prace"], ["osobni", "rodina"], ["prace"]), { calendarIDs: ["osobni", "prace"], plus: false });
assert.deepEqual(strip(["prace"], ["osobni"], ["zdravi"]), { calendarIDs: ["osobni", "zdravi", "prace"], plus: false });
assert.deepEqual(strip(["prace"], ["osobni"], ["zdravi"], ["rodina"]), { calendarIDs: ["osobni", "rodina"], plus: true });

console.log("view event block: ok");
