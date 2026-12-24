// When the week's active people would say exactly how many were behind a number
// that was left out. The week counts different people, so next to hidden ones it
// normally gives only a bound.
//
// Leaving the week out only when a value is settled would itself say so to
// whoever knows this rule. So it stays out from one person before that, and its
// absence leaves two values open.
import { SMALLEST_GROUP } from "./usage_numbers";

const MOST_HIDDEN = SMALLEST_GROUP - 1;
const isHidden = (people: number) => people > 0 && people < SMALLEST_GROUP;

/**
 * One day of the week. `active` is how many people it counted, undefined when
 * this process did not count it. `lastSeen` is how many of the week's people
 * were seen last on that day, so together they are the week.
 */
export type WeekDay = { active: number | undefined; lastSeen: number };

/**
 * The week is at most the sum of its days, and a hidden day at most 4. When the
 * week reaches that sum, every hidden day has to be 4. For a day this process
 * did not count, `lastSeen` stands in: it is the least the day can have been.
 * Such a week needs more room, because the guess itself would show in whether
 * the week goes out. usage_day.test.ts tries every small week for both.
 */
export function weekSettlesDay(days: WeekDay[]): boolean {
  let hidden = 0, room = 0;
  for (const { active, lastSeen } of days) {
    const people = active ?? lastSeen;
    if (isHidden(people)) hidden++;
    room += (isHidden(people) ? MOST_HIDDEN : people) - lastSeen;
  }
  return hidden > 0 && room <= (days.some(({ active }) => active === undefined) ? 3 : 1);
}

/** Separate groups of people seen in the week. A hidden one has at least `least` people. */
export type WeekGroup = { published: number } | { least: number };

/** The week is at least the sum of the groups in it. When they fill it, every hidden one is as small as it can be. */
export function weekSettlesGroup(week: number, groups: WeekGroup[]): boolean {
  const least = groups.reduce((sum, group) => sum + ("published" in group ? group.published : group.least), 0);
  return groups.some(group => "least" in group) && week - least <= 1;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const activeOn = new Map<number, number>();

/** Keeps a published day's active people, hidden or not, until its week is counted. Only the total is kept. */
export function rememberActiveDay(day: number, people: number) {
  activeOn.set(day, people);
}

/** The seven days of the week that began then. Forgets them and older ones. */
export function takeWeekDays(week: number, lastSeen: readonly number[]): WeekDay[] {
  const days = lastSeen.map((people, index) => ({ active: activeOn.get(week + index * DAY_MS), lastSeen: people }));
  for (const day of activeOn.keys()) if (day < week + 7 * DAY_MS) activeOn.delete(day);
  return days;
}
