import assert from "node:assert/strict";
import test from "node:test";
import { DEMO_NOW, DEMO_TIME_ZONE, demoState } from "./demo";
import { personEntries } from "./list";
import { meetingsByEmail, meetingsWith, planSlots, seeingSoon } from "./meetings";
import type { Meeting, PeopleState } from "./model";
import { wordsFor } from "./words";

const everybody = personEntries(demoState.people, "cs");
const jana = everybody.find(entry => entry.name === "Jana Nová")!.card;
const words = wordsFor({ language: "en", timeZone: DEMO_TIME_ZONE, hour12: false });
const soon = (meetings: Meeting[]) =>
  seeingSoon(everybody, meetingsByEmail(meetings), DEMO_NOW, DEMO_TIME_ZONE).map(({ item, meeting }) => `${item.name}: ${words.when(meeting, DEMO_NOW)}`);
const without = (id: string, change: Partial<Meeting>) => demoState.meetings.map(meeting => (meeting.id === id ? { ...meeting, ...change } : meeting));

test("seeing soon holds those who said they come, nearest first, each once", () => {
  assert.deepEqual(soon(demoState.meetings), ["Jana Nová: today 12:30", "Klára Malá: today 15:00", "Petr Horák: tomorrow 14:00", "Ema: Saturday, January 9, 08:00"]);
  const unanswered = without("physio", { guests: [{ email: "klara@example.cz", answer: "unanswered" }] });
  assert.ok(!soon(unanswered).some(line => line.startsWith("Klára")));
  const called = without("physio", { guests: [{ email: "KLARA@example.cz", answer: "unanswered", isOrganizer: true }] });
  assert.ok(soon(called).some(line => line.startsWith("Klára")), "whoever calls the meeting comes");
  assert.ok(!soon(without("physio", { answer: "declined" })).some(line => line.startsWith("Klára")), "I do not go");
  assert.ok(!soon(without("physio", { isCanceled: true })).some(line => line.startsWith("Klára")));
});

test("together is the next and the past, by any address of the person", () => {
  const { next, past } = meetingsWith(jana, meetingsByEmail(demoState.meetings), DEMO_NOW, DEMO_TIME_ZONE);
  assert.deepEqual(next.map(meeting => meeting.id), ["lunch", "talk"]);
  assert.deepEqual(past.map(meeting => meeting.id), ["cinema", "concert", "start"]);
  assert.equal(words.whenLeft(next[0]!, DEMO_NOW), "today 12:30, in 1 h 6 min");
  assert.equal(words.whenLeft(past[0]!, DEMO_NOW), "December 18");
  assert.deepEqual(meetingsWith(everybody.find(entry => entry.name === "Eva Dostálová")!.card, meetingsByEmail(demoState.meetings), DEMO_NOW, DEMO_TIME_ZONE), { next: [], past: [] });
});

const slots = (state: PeopleState, minutes = 60) =>
  planSlots(state, jana, minutes, DEMO_NOW, DEMO_TIME_ZONE).slice(0, 3)
    .map(slot => `${words.day(slot.start, DEMO_NOW)} ${words.time(slot.start)}–${words.time(slot.end)}${slot.mention ? ` (${slot.mention.title})` : ""}`);

test("planning offers the first free slot of each day, and a day with the name in it is only marked", () => {
  assert.deepEqual(slots(demoState), ["tomorrow 11:00–12:00 (Jana na služební cestě)", "Friday, January 8 10:00–11:00 (Jana na služební cestě)", "Saturday, January 9 14:00–15:00"]);
});

test("only my time and the time the person said yes to are taken away", () => {
  const calendars = demoState.calendars.map(calendar => ({ ...calendar, takesMyTime: calendar.id !== "own" }));
  assert.match(slots({ ...demoState, calendars })[0]!, /^tomorrow 08:00/, "a calendar that does not take my time");
  const meetings: Meeting[] = [{ ...demoState.meetings.find(meeting => meeting.id === "talk")!, id: "theirs", calendars: ["shared"], originCalendarID: "shared", start: new Date(Date.UTC(2027, 0, 8, 9)), end: new Date(Date.UTC(2027, 0, 8, 10)) }, ...demoState.meetings];
  assert.match(slots({ ...demoState, meetings })[1]!, /^Friday, January 8 11:00/, "Jana is there");
});

test("a day that is not loaded is never free, and a change of the clock moves nothing", () => {
  assert.deepEqual(slots({ ...demoState, meetingsKnown: [] }), []);
  const march = Date.UTC(2027, 2, 27, 10);
  const [sunday] = planSlots({ ...demoState, meetings: [] }, jana, 60, march, DEMO_TIME_ZONE);
  assert.equal(words.time(sunday!.start), "08:00");
});
