// Plays 60 days of a small made-up community through the real count, then acts
// as somebody who keeps every published sample and tries to work out what was
// left out by adding and subtracting. Everything happens in summer 2001, where
// no other suite has rows.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { UsageCount } from "./usage_day_queries";
import type { UsageLabels, UsageName } from "./usage_numbers";

const HOUR = 3600_000, DAY = 24 * HOUR, DAYS = 60;
const FIRST = Date.parse("2001-07-02T00:00:00Z"); // a Monday
/** Weeks whose people come on one day only, with how many come on the small day. */
const TIGHT: Record<number, number> = { 2: 4, 5: 3 };
/** The Sunday that only three people plan. */
const SPARSE = FIRST + (4 * 7 + 6) * DAY;

/** Unknown counts by name; a cell is the sum of some of them. */
type Cell = { key: string; total: string; atoms: string[]; people: Set<string> | number };
type Known = { atoms: string[]; value: number };

/** What follows from the known sums by adding and subtracting them. */
class Attack {
  private zero = new Set<string>();
  /** Each row lacks the pivots of the rows before it, so one pass in this order reduces a sum. */
  private rows: { pivot: string; terms: Map<string, number>; value: number }[] = [];
  constructor(known: Known[]) {
    // Counts are never negative, so a sum of zero settles each of its parts.
    for (const { atoms, value } of known) if (value === 0) for (const atom of atoms) this.zero.add(atom);
    for (const { atoms, value } of known) {
      const rest = this.reduce(atoms);
      const pivot = [...rest.terms.keys()][0];
      if (pivot === undefined) continue;
      const by = rest.terms.get(pivot)!;
      this.rows.push({ pivot, value: (value - rest.value) / by, terms: new Map([...rest.terms].map(([atom, factor]) => [atom, factor / by])) });
    }
  }
  private reduce(atoms: string[]) {
    const terms = new Map(atoms.filter(atom => !this.zero.has(atom)).map(atom => [atom, 1]));
    let value = 0;
    for (const row of this.rows) {
      const factor = terms.get(row.pivot);
      if (!factor) continue;
      value += factor * row.value;
      for (const [atom, by] of row.terms) {
        const left = (terms.get(atom) ?? 0) - factor * by;
        if (Math.abs(left) < 1e-9) terms.delete(atom); else terms.set(atom, left);
      }
    }
    return { terms, value };
  }
  /** The sum's value, or undefined when the known sums do not settle it. */
  solve(atoms: string[]) {
    const { terms, value } = this.reduce(atoms);
    return terms.size ? undefined : Math.round(value);
  }
}

const cellKey = (name: string, labels: UsageLabels, start: number) => JSON.stringify([name, start, ...Object.entries(labels).sort().flat()]);
const size = (cell: Cell) => typeof cell.people === "number" ? cell.people : cell.people.size;

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Run only against a test database");
  process.env.SENTRY_DSN = "";
  const { eq, inArray } = await import("drizzle-orm");
  const t = await import("@musubi/db");
  const { db } = t;
  const { metricsRegistry } = await import("./metrics");
  const { countUsage } = await import("./usage_day_queries");
  const { SMALLEST_GROUP, USAGE_NUMBERS } = await import("./usage_numbers");
  const { recordUsage } = await import("./usage_day");

  let seed = 20010702;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const upTo = (limit: number) => Math.floor(random() * limit);
  const mark = randomUUID();
  const weekOf = (moment: number) => FIRST + Math.floor((moment - FIRST) / (7 * DAY)) * 7 * DAY;
  const dayOf = (moment: number) => Math.floor(moment / DAY) * DAY;

  // --- The community: 60 people from before, then more every few days ---------
  const ZONES = [["UTC", 0], ["Asia/Tokyo", 9], ["America/Phoenix", -7]] as const; // no clock changes
  const people = Array.from({ length: 130 }, (_, index) => {
    const [zone, offset] = ZONES[index % 5 ? 0 : 1 + index % 2];
    // Every third week almost nobody joins.
    let createdAt = index < 60 ? FIRST - (1 + upTo(90)) * DAY + upTo(DAY) : FIRST + upTo(DAYS) * DAY + upTo(DAY);
    if (index % 25 && weekOf(createdAt) / (7 * DAY) % 3 < 1) createdAt += 7 * DAY;
    return { id: `${mark}-${index}`, createdAt, zone, offset, habit: random(), lastSeen: 0, clients: index % 3 ? ["web"] : index % 2 ? ["web", "app"] : ["app"] };
  });
  const atomValues = new Map<string, number>();
  const cells = new Map<string, Cell>();
  /** Files one person's item under its atom and under every number it belongs to. */
  const file = (person: string, atom: string, into: [name: UsageName, labels: UsageLabels, start: number][]) => {
    atomValues.set(atom, (atomValues.get(atom) ?? 0) + 1);
    for (const [name, labels, start] of into) {
      const key = cellKey(name, labels, start);
      const cell = cells.get(key) ?? { key, total: "", atoms: [], people: new Set<string>() };
      cells.set(key, cell);
      if (!cell.atoms.includes(atom)) cell.atoms.push(atom);
      (cell.people as Set<string>).add(person);
    }
  };
  const clock = (local: number) => String(new Date(local).getUTCHours()).padStart(2, "0");
  const WEEKDAY = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

  const events: (typeof t.events.$inferInsert)[] = [];
  const imports: string[] = [];
  const seenOn: string[][] = [];
  const end = FIRST + DAYS * DAY;
  for (let day = FIRST; day < end; day += DAY) {
    // Some days are busy, some belong to a handful of people.
    const week = Math.floor((day - FIRST) / (7 * DAY)) % 4;
    // Two of four weeks run by office hours, one with a lone late planner and one with a lone quiet day.
    const office = week % 2 === 1, late = week === 1 && day === weekOf(day) + 2 * DAY, quiet = week === 3 && day === weekOf(day) + 3 * DAY;
    const mood = office ? quiet ? 0 : 0.6 : random() < 0.4 ? 0.06 : 0.35;
    const here = people.filter(person => person.createdAt < day);
    // In two weeks everybody comes on one day only, and exactly 3 or 4 on Wednesday.
    const tight = TIGHT[Math.floor((day - FIRST) / (7 * DAY))], weekday = Math.floor((day - FIRST) / DAY) % 7;
    seenOn.push([]);
    if (tight) seenOn[seenOn.length - 1].push(...here.slice(weekday * 7, weekday * 7 + (weekday === 2 ? tight : 7)).map(person => person.id));
    for (const person of here) {
      if (random() < mood + person.habit / 3 && !tight) seenOn[seenOn.length - 1].push(person.id);
      const lone = late && person === here[1] || quiet && person === here[1];
      if (!lone && (random() > mood || office && person.offset)) continue;
      for (let index = upTo(3); index >= 0; index--) {
        const createdAt = day + (late && lone ? 22 : office || random() < 0.7 ? 8 + upTo(4) : upTo(24)) * HOUR + upTo(HOUR);
        let start = day + upTo(5) * DAY + (office || random() < 0.7 ? 9 + upTo(5) : upTo(24)) * HOUR;
        const wall = dayOf(start + person.offset * HOUR);
        if (here.indexOf(person) < 3 ? weekOf(day) === weekOf(SPARSE) : wall === SPARSE) start += here.indexOf(person) < 3 ? SPARSE - wall : -DAY;
        const id = randomUUID();
        events.push({ id, creatorID: person.id, title: "Played", color: "#123456", organizer: "Played", start: new Date(start), end: new Date(start), createdAt: new Date(createdAt) });
        if (random() < 0.2) {
          imports.push(id); // counts nowhere
          continue;
        }
        const hour = clock(createdAt + person.offset * HOUR);
        file(person.id, `made ${day} ${hour}`, [["musubi_usage_new_events", {}, day], ["musubi_usage_created_events_by_hour", { hour }, weekOf(day)]]);
        const local = start + person.offset * HOUR;
        const week = weekOf(local);
        file(person.id, `planned ${dayOf(local)} ${clock(local)}`, [["musubi_usage_planned_events_by_hour", { hour: clock(local) }, week],
          ["musubi_usage_planned_events_by_weekday", { weekday: WEEKDAY[new Date(local).getUTCDay()] }, week]]);
      }
    }
  }

  const savedCursors = await Promise.all((["usage-day", "usage-week"] as const).map(async name => [name, await t.getDispatchCursor(name)] as const));
  const clearCursors = () => db.delete(t.dispatchCursors).where(inArray(t.dispatchCursors.name, ["usage-day", "usage-week"]));
  try {
    await db.insert(t.user).values(people.map(({ id, createdAt }) => ({ id, name: "Played", email: `${id}@example.test`, createdAt: new Date(createdAt) })));
    await db.insert(t.userSettings).values(people.map(({ id, zone }) => ({ id, timezone: zone })));
    const USER_AGENT: Record<string, string> = { web: "Mozilla/5.0 (X11; Linux) Chrome/140 Safari/537", app: "okhttp/4.12.0" };
    await db.insert(t.session).values(people.flatMap(({ id, clients }) => clients.map(client => ({ id: `${id}-${client}`, token: randomUUID(), userId: id,
      createdAt: new Date(0), updatedAt: new Date(0), expiresAt: new Date(end + 30 * DAY), userAgent: USER_AGENT[client] }))));
    for (let index = 0; index < events.length; index += 500) await db.insert(t.events).values(events.slice(index, index + 500));
    const synced = new Set(imports), made = events.filter(({ id }) => !synced.has(id!));
    for (let index = 0; index < made.length; index += 500)
      await db.insert(t.eventUsers).values(made.slice(index, index + 500).map(({ id, creatorID, createdAt }) => ({ eventID: id!, userID: creatorID, createdAt })));
    const calendarID = randomUUID();
    await db.insert(t.calendars).values({ id: calendarID, creatorID: people[0].id, name: "Played", color: "#123456" });
    await db.insert(t.externalEvents).values(imports.map(eventID => ({ provider: "google", eventID, calendarID, externalCalendarID: "played", externalEventID: randomUUID() })));
    const connected = people.slice(0, 25);
    await db.insert(t.externalCalendars).values(connected.map(({ id }) => ({ provider: "google", userID: id, accountID: "played", externalCalendarID: randomUUID() })));
    await db.insert(t.account).values(connected.map(({ id }) => ({ id, accountId: id, providerId: "google", userId: id, updatedAt: new Date(FIRST) })));

    // --- Play: after every midnight, count and keep what was published --------
    await clearCursors();
    const published = new Map<string, number>();
    const returned = new Map<string, string>();
    /** Numbers whose parts overlap nothing else that goes out: people of different features, calendars, runs and writes. */
    const alone = new Set<UsageName>();
    const keep = async (period: "day" | "week", start: number, counts: UsageCount[]) => {
      for (const [name, definition] of Object.entries(USAGE_NUMBERS) as [UsageName, { period: string }][]) {
        if (definition.period !== period || name === "musubi_usage_snapshot_complete") continue;
        for (const { labels: { service: _service, ...labels }, value } of (await metricsRegistry.getSingleMetric(name)!.get()).values)
          if (!Number.isNaN(value)) published.set(cellKey(name, labels as UsageLabels, start), value);
      }
      for (const { name, labels, value, people: behind } of counts) {
        const key = cellKey(name, labels, start);
        if (name === "musubi_usage_connected_people") {
          const broken = counts.find(count => count.name === "musubi_usage_reconnect_people" && count.labels.provider === labels.provider)!;
          const [bad, good] = [`broken ${start} ${labels.provider}`, `working ${start} ${labels.provider}`];
          atomValues.set(bad, broken.value).set(good, value - broken.value);
          cells.set(key, { key, total: "", atoms: [bad, good], people: value });
          const part = cellKey(broken.name, labels, start);
          cells.set(part, { key: part, total: "", atoms: [bad], people: broken.value });
          cells.set(`${part} working`, { key: `${part} working`, total: "", atoms: [good], people: value - broken.value });
        } else if (["feature_people", "sharing_people", "shared_calendars", "new_tasks", "sync_runs", "provider_writes"].some(end => name === `musubi_usage_${end}`)) {
          alone.add(name);
          atomValues.set(key, value);
          cells.set(key, { key, total: "", atoms: [key], people: behind });
        }
      }
    };
    const play = async (period: "day" | "week", midnight: number) => {
      let counts: UsageCount[] = [];
      assert.equal(await recordUsage(period, new Date(midnight + 5_000), async (...args) => counts = await countUsage(...args)), "recorded");
      const start = midnight - (period === "day" ? DAY : 7 * DAY);
      await keep(period, start, counts);
      return { counts, start };
    };
    const activeWeeks: { start: number; people: number }[] = [];
    const truth = (counts: UsageCount[], start: number, names: string[]) => {
      // The count and this model agree, so the model's sums are the published ones.
      for (const { name, labels, value, people: behind } of counts) {
        if (!names.includes(name.replace("musubi_usage_", ""))) continue;
        const cell = cells.get(cellKey(name, labels, start));
        assert.ok(cell, `${name} ${JSON.stringify(labels)} is not in the model`);
        assert.equal(cell.atoms.reduce((sum, atom) => sum + atomValues.get(atom)!, 0), value, cell.key);
        assert.equal(size(cell), behind, cell.key);
      }
    };
    for (let index = 0; index < DAYS; index++) {
      const day = FIRST + index * DAY, noon = day + DAY / 2;
      const seen = people.filter(person => seenOn[index].includes(person.id));
      for (const person of seen) {
        person.lastSeen = noon;
        const client = person.clients.length > 1 ? "both" : person.clients[0];
        file(person.id, `seen ${day} ${client}`, [["musubi_usage_active_people", {}, day], ["musubi_usage_active_people_by_client", { client }, day]]);
      }
      if (seen.length) await db.update(t.session).set({ updatedAt: new Date(noon) }).where(inArray(t.session.userId, seen.map(person => person.id)));
      const broken = connected.slice(0, upTo(9)).map(person => person.id);
      await db.update(t.account).set({ syncStatus: "active" }).where(inArray(t.account.userId, connected.map(person => person.id)));
      if (broken.length) await db.update(t.account).set({ syncStatus: "reconnect_required" }).where(inArray(t.account.userId, broken));
      const daily = await play("day", day + DAY);
      truth(daily.counts, daily.start, ["active_people", "active_people_by_client", "new_events"]);
      if ((index + 1) % 7) continue;
      const weekly = await play("week", day + DAY);
      activeWeeks.push({ start: weekly.start, people: weekly.counts.find(count => count.name === "musubi_usage_active_people_week")!.value });
      truth(weekly.counts, weekly.start, ["created_events_by_hour", "planned_events_by_hour", "planned_events_by_weekday"]);
      for (const person of people) {
        const ago = (weekly.start - weekOf(person.createdAt)) / (7 * DAY);
        if ([1, 4, 12].includes(ago)) returned.set(`${person.id} ${ago}`, person.lastSeen >= Math.max(weekly.start, person.createdAt + DAY) ? "yes" : "no");
      }
    }
    const lastWeek = FIRST + Math.floor(DAYS / 7) * 7 * DAY;
    // One joining week is seen again in up to four numbers: its size, then who came back.
    for (const person of people) {
      const joined = weekOf(person.createdAt);
      const answers = [1, 4, 12].map(ago => [ago, returned.get(`${person.id} ${ago}`)] as const).filter(([, seen]) => seen);
      file(person.id, `joined ${joined} ${answers.join(" ")}`, [
        ...(joined >= FIRST && joined < lastWeek ? [["musubi_usage_new_people", {}, joined] as [UsageName, UsageLabels, number]] : []),
        ...answers.map(([ago, seen]) => ["musubi_usage_joined_people", { joined_weeks_ago: String(ago), seen: seen! }, joined + ago * 7 * DAY] as [UsageName, UsageLabels, number])]);
    }

    // --- The attack -------------------------------------------------------------
    const PART: Partial<Record<UsageName, string>> = Object.fromEntries((Object.entries(USAGE_NUMBERS) as [UsageName, { partsOf?: string }][]).map(([name, { partsOf }]) => [name, partsOf]));
    // Only what was counted: the unfinished ninth week never goes out.
    const all = [...cells.values()].filter(({ key }) => {
      const [name, start] = JSON.parse(key.replace(/ working$/, "")) as [UsageName, number];
      return start >= FIRST && start < (USAGE_NUMBERS[name].period === "week" ? lastWeek : end);
    });
    for (const cell of all) {
      const [name, start, ...labels] = JSON.parse(cell.key.replace(/ working$/, "")) as [UsageName, number, ...string[]];
      const at = labels.indexOf(PART[name] ?? "");
      cell.total = JSON.stringify([name, start, ...labels.filter((_, index) => at < 0 || (index !== at && index !== at + 1))]);
      if (published.get(cell.key)) assert.ok(size(cell) >= SMALLEST_GROUP, `${cell.key} stands for ${size(cell)} people`);
    }
    const valueOf = (atoms: string[]) => atoms.reduce((sum, atom) => sum + atomValues.get(atom)!, 0);
    const zeroes = (known: Map<string, number>): Known[] => {
      // A published series without a cell in the model is a zero; it settles nothing the model has.
      for (const [key, value] of known) if (!cells.has(key)) assert.equal(value, 0, key);
      return all.filter(cell => known.has(cell.key)).map(cell => ({ atoms: cell.atoms, value: known.get(cell.key)! }));
    };
    const broken = (known: Known[], out: Set<string>) => {
      const attack = new Attack(known);
      return all.filter(cell => !out.has(cell.key)).flatMap((cell) => {
        const value = attack.solve(cell.atoms);
        if (value !== undefined) assert.equal(value, valueOf(cell.atoms), `the attack is wrong about ${cell.key}`);
        return value ? [cell.key] : [];
      });
    };
    const outside = new Set(published.keys());
    const hidden = all.filter(cell => !outside.has(cell.key));
    // Working connections are no number of their own: large ones may be worked out, small ones may not.
    const secret = (keys: string[]) => keys.filter(key => !(key.endsWith(" working") && size(cells.get(key)!) >= SMALLEST_GROUP));
    // The week's active people are no sum of anything; their own attack follows.
    const WEEK = "musubi_usage_active_people_week";
    const known = zeroes(new Map([...published].filter(([key]) => JSON.parse(key)[0] !== WEEK)));
    assert.deepEqual(secret(broken(known, outside)), [], "sums and differences give back values that were left out");

    // Nor is what remains of a total a small group in disguise.
    const attack = new Attack(known);
    let remainders = 0;
    for (const total of new Set(hidden.map(cell => cell.total))) {
      const rest = hidden.filter(cell => cell.total === total);
      if (attack.solve(rest.flatMap(cell => cell.atoms)) === undefined || rest.some(cell => typeof cell.people === "number")) continue;
      remainders++;
      const behind = new Set(rest.flatMap(cell => [...cell.people as Set<string>]));
      assert.ok(behind.size >= SMALLEST_GROUP, `${total}: the rest stands for ${behind.size} people`);
    }

    // --- The week's active people --------------------------------------------------
    // They are no sum, so here the attack tries every value of the hidden days,
    // and it knows the rule by which the week itself is left out.
    const weekAttack = (shown: (week: number, days: number, hidden: number) => boolean) => activeWeeks.flatMap(({ start, people: week }) => {
      const days = Array.from({ length: 7 }, (_, index) => start + index * DAY);
      const visible = days.flatMap(day => published.get(cellKey("musubi_usage_active_people", {}, day)) ?? []);
      const hiddenDays = 7 - visible.length, sum = visible.reduce((total, value) => total + value, 0);
      if (!hiddenDays) return [];
      const goesOut = shown(week, sum, hiddenDays);
      const possible = [1, 2, 3, 4].filter((value) => {
        const most = sum + value + 4 * (hiddenDays - 1), least = Math.max(value, ...visible);
        return goesOut ? week <= most : Array.from({ length: most - least + 1 }, (_, index) => least + index).some(other => !shown(other, sum, hiddenDays));
      });
      assert.ok(possible.length, `the attack found no value for the week of ${new Date(start).toISOString()}`);
      return possible.length === 1 ? [start] : [];
    });
    const goesOut = (week: number, sum: number, hiddenDays: number) => week >= SMALLEST_GROUP && week < sum + 4 * hiddenDays - 1;
    for (const { start, people: week } of activeWeeks) {
      const sizes = Array.from({ length: 7 }, (_, index) => published.get(cellKey("musubi_usage_active_people", {}, start + index * DAY)));
      const hiddenDays = sizes.filter(value => value === undefined).length;
      const expected = !hiddenDays || goesOut(week, sizes.reduce<number>((sum, value) => sum + (value ?? 0), 0), hiddenDays);
      assert.equal(published.get(cellKey(WEEK, {}, start)), expected ? week : undefined, "the week goes out unless it would settle a day");
    }
    assert.deepEqual(weekAttack(goesOut), [], "the week gives a hidden day back");
    assert.deepEqual(weekAttack(() => true), [FIRST + 2 * 7 * DAY], "a week that always goes out gives the day of 4 back");
    assert.deepEqual(weekAttack((week, sum, hiddenDays) => week < sum + 4 * hiddenDays), [FIRST + 2 * 7 * DAY], "so does one that stays out only then");
    // From below: separate groups seen in the week cannot be more than the week.
    for (const { start, people: week } of activeWeeks) {
      if (!published.has(cellKey(WEEK, {}, start))) continue;
      const groups = [cellKey("musubi_usage_new_people", {}, start), ...["1", "4", "12"].map(joined_weeks_ago => cellKey("musubi_usage_joined_people", { joined_weeks_ago, seen: "yes" }, start))];
      const shown = groups.reduce((sum, key) => sum + (published.get(key) ?? 0), 0), left = groups.filter(key => !published.has(key)).length;
      assert.ok(week >= shown + left, "the model's groups are not separate");
      assert.ok(!left || week - shown - left > 0, "the week gives a hidden group back");
    }
    const weeksOut = activeWeeks.filter(({ start }) => !published.has(cellKey(WEEK, {}, start))).length;
    assert.equal(weeksOut, 2);

    // --- The attack works: it breaks the two ways that leak --------------------
    const large = all.filter(cell => size(cell) >= SMALLEST_GROUP && !cell.key.endsWith(" working"));
    const onlySmall = broken(large.map(cell => ({ atoms: cell.atoms, value: valueOf(cell.atoms) })), new Set(large.map(cell => cell.key)));
    for (const name of ["active_people_by_client", "reconnect_people", "joined_people", "new_events", "created_events_by_hour"])
      assert.ok(onlySmall.some(key => key.startsWith(`["musubi_usage_${name}"`)), `${name}: leaving out only the small part did not give it back`);
    // Seven days sent every day: neighbours differ by the day that came and the day that went.
    const days = new Map<number, string[]>();
    for (const atom of atomValues.keys()) if (atom.startsWith("made ")) days.set(Number(atom.split(" ")[1]), [...days.get(Number(atom.split(" ")[1])) ?? [], atom]);
    const rolling = Array.from({ length: DAYS - 6 }, (_, index) => Array.from({ length: 7 }, (_day, back) => days.get(FIRST + (index + back) * DAY) ?? []).flat());
    const overlapping = broken([...known.filter(({ atoms }) => !atoms.some(atom => atom.startsWith("made ") && atoms.length > 1 && !days.get(Number(atom.split(" ")[1]))!.every(other => atoms.includes(other)))),
      ...rolling.map(atoms => ({ atoms, value: valueOf(atoms) }))], outside);
    assert.ok(overlapping.some(key => key.includes("musubi_usage_new_events")), "windows that overlap give a small day back");

    // The play had something to hide and something to show in every number that shares a total.
    for (const name of ["active_people_by_client", "joined_people", "new_people", "new_events", "reconnect_people", "created_events_by_hour", "planned_events_by_hour", "planned_events_by_weekday"]) {
      const own = all.filter(cell => cell.key.startsWith(`["musubi_usage_${name}"`));
      assert.ok(own.some(cell => outside.has(cell.key)), `${name}: nothing was published`);
      assert.ok(own.some(cell => !outside.has(cell.key)), `${name}: nothing was hidden`);
    }
    assert.ok(remainders > 10, "few totals had a known rest");
    // A new number has to be put in the model, or named as one that shares nothing.
    const modelled = new Set<string>([...all.map(cell => JSON.parse(cell.key.replace(/ working$/, ""))[0]), ...alone,
      "musubi_usage_feature_people", "musubi_usage_new_tasks", "musubi_usage_sync_runs", "musubi_usage_provider_writes", "musubi_usage_shared_calendars", "musubi_usage_sharing_people", WEEK, "musubi_usage_snapshot_complete"]);
    assert.deepEqual(Object.keys(USAGE_NUMBERS).filter(name => !modelled.has(name)), []);
    console.log(`usage statistics privacy: 60 days, ${published.size} samples, ${hidden.length} left out, none worked out; the same attack breaks ${onlySmall.length} without a second part and ${overlapping.length} with overlapping weeks; ${activeWeeks.length - weeksOut} of ${activeWeeks.length} weeks show their active people`);
  } finally {
    await clearCursors();
    for (const [name, value] of savedCursors) if (value) await t.setDispatchCursor(name, value);
    await db.delete(t.calendars).where(inArray(t.calendars.creatorID, people.map(person => person.id)));
    await db.delete(t.user).where(inArray(t.user.id, people.map(person => person.id)));
    assert.equal((await db.select().from(t.events).where(eq(t.events.title, "Played"))).length, 0);
  }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
