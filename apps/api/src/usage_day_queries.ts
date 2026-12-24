// What the usage statistics count in the database. Every statement
// returns totals only, together with how many people are behind each of them.
import { Pool } from "pg";
import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { config } from "@musubi/config";
import { awaitsConversion } from "@musubi/db";
import { clientFamilySql } from "./product_metrics";
import { SMALLEST_GROUP, type UsageLabels, type UsageName, type UsagePeriod } from "./usage_numbers";

export type UsageCount = {
  name: UsageName; labels: UsageLabels; value: number;
  /** The smallest group of people the value would give away. */
  people: number;
  /** A small part of the same total was left out of another number, so one part has to stay out here too. */
  leftOutBeside?: boolean;
  /** The week's active people by the day they were last seen on, Monday first. */
  lastSeen?: number[];
};

export const DAY_MS = 24 * 60 * 60 * 1000;
export const PERIOD_MS: Record<UsagePeriod, number> = { day: DAY_MS, week: 7 * DAY_MS };
export const USAGE_STATEMENT_LIMIT_MS = 30_000;

/** Columns are UTC without a zone; a Date parameter would arrive in the process's own zone. */
const at = (moment: number) => sql`${new Date(moment).toISOString().slice(0, -1)}::timestamp`;

/** People of this server: not members from another server, guests, or accounts still being converted. */
const people = () => sql`people as materialized (
  select "user".id, "user".created_at, coalesce(zone.name, 'UTC') as zone
  from "user"
  left join user_settings on user_settings.id = "user".id
  left join pg_timezone_names zone on zone.name = user_settings.timezone
  where not "user".is_external and not "user".is_anonymous and not (${awaitsConversion()})
)`;

/**
 * A session row moves to the time of the last request, at most an hour late
 * (`session.updateAge`). So this counts from the start of the period and has no
 * end: who was seen in it and again just after midnight must not disappear.
 */
const seen = (start: number) => sql`seen as materialized (
  select people.id, session.updated_at as seen_at, ${clientFamilySql(sql`session.user_agent`, "client")} as client
  from session join people on people.id = session.user_id
  where session.updated_at >= ${at(start)} and ${clientFamilySql(sql`session.user_agent`, "client")} <> 'bot'
)`;

const seenPeople = (start: number) => sql`with ${people()}, ${seen(start)},
person as (
  select id, bool_or(client = 'web') as web, bool_or(client = 'app') as app from seen group by id
), counted(name, labels, people) as (
  select 'musubi_usage_active_people', '{}'::jsonb, count(*) from person
  union all select 'musubi_usage_active_people_by_client',
    jsonb_build_object('client', case when web and app then 'both' when web then 'web' when app then 'app' else 'unknown' end), count(*) from person group by 2
) select name, labels, people::float8 as value, people::float8 as people from counted`;

/** Whoever moved past midnight before the count was seen on the last day. */
const seenInWeek = (start: number) => sql`with ${people()}, ${seen(start)},
person as (
  select id, least(floor(extract(epoch from max(seen_at) - ${at(start)}) / 86400), 6) as day from seen group by id
), last_seen as (
  select days.day, count(person.id) as people from generate_series(0, 6) as days(day) left join person using (day) group by days.day
) select 'musubi_usage_active_people_week' as name, '{}'::jsonb as labels, sum(people)::float8 as value, sum(people)::float8 as people,
  jsonb_agg(people order by day) as "lastSeen" from last_seen`;

/** Whoever joined in one week is followed as one group: 1, 4 and 12 weeks later. */
const returningPeople = (start: number) => sql`with ${people()}, ${seen(start)},
joined as (
  select ago.weeks, exists (select 1 from seen where seen.id = people.id and seen.seen_at >= people.created_at + interval '1 day') as returned
  from (values (1), (4), (12)) as ago(weeks)
  join people on people.created_at >= ${at(start)} - ago.weeks * interval '7 days' and people.created_at < ${at(start)} - (ago.weeks - 1) * interval '7 days'
) select 'musubi_usage_joined_people' as name, jsonb_build_object('joined_weeks_ago', weeks::text, 'seen', case when returned then 'yes' else 'no' end) as labels,
  count(*)::float8 as value, count(*)::float8 as people from joined group by weeks, returned`;

const sharingAndConnections = () => sql`with ${people()},
shared as materialized (
  select calendar_id, count(*) as members from calendar_members group by calendar_id having count(*) >= 2
), connected as (
  select external_calendars.provider, people.id,
    bool_or(coalesce(account.sync_status = 'reconnect_required', false)) as broken
  from external_calendars join people on people.id = external_calendars.user_id
  left join account on account.user_id = people.id and account.provider_id = external_calendars.provider
  where not external_calendars.disabled and external_calendars.provider in ('google', 'microsoft', 'caldav')
  group by external_calendars.provider, people.id
), connection as (
  select provider, count(*) as everybody, count(*) filter (where broken) as broken, count(*) filter (where not broken) as working from connected group by provider
), counted(name, labels, value, people) as (
  select 'musubi_usage_sharing_people', '{}'::jsonb, count(distinct people.id), count(distinct people.id)
    from shared join calendar_members using (calendar_id) join people on people.id = calendar_members.user_id
  union all select 'musubi_usage_shared_calendars',
    jsonb_build_object('members', case when members = 2 then '2' when members <= 5 then '3-5' else '6+' end),
    count(distinct shared.calendar_id), count(distinct people.id)
    from shared join calendar_members using (calendar_id) join people on people.id = calendar_members.user_id group by 2
  union all select 'musubi_usage_connected_people', jsonb_build_object('provider', provider), everybody, everybody from connection
  -- Everybody minus the broken gives the working ones, so the smaller of the two decides.
  union all select 'musubi_usage_reconnect_people', jsonb_build_object('provider', provider), broken, least(broken, coalesce(nullif(working, 0), broken)) from connection
) select name, labels, value::float8 as value, people::float8 as people from counted`;

/**
 * Somebody created the event in Musubi: that stores the creator's own answer in
 * the same transaction, so at the same moment. A sync stores no answers, so an
 * event that only arrived through one never counts, whatever happens to it later.
 */
const createdHere = () => sql`exists (select 1 from event_users
  where event_users.event_id = events.id and event_users.user_id = events.creator_id and event_users.created_at = events.created_at)`;

/** An exception to a series is part of the series. */
const made = (start: number, end: number) => sql`made as materialized (
  select people.id as person, events.created_at, people.zone
  from events join people on people.id = events.creator_id
  where events.series_id is null and events.created_at >= ${at(start)} and events.created_at < ${at(end)} and ${createdHere()}
)`;

/** Each change of a task that somebody makes is recorded in task_mutations. A sync records none,
 * and a copy that was refused names the task it would have been made from. */
const newItems = (start: number, end: number) => sql`with ${people()}, ${made(start, end)},
task as (
  select people.id as person from tasks join people on people.id = tasks.creator_id
  where tasks.created_at >= ${at(start)} and tasks.created_at < ${at(end)} and exists (select 1 from task_mutations
    where task_mutations.actor_id = tasks.creator_id and task_mutations.task_id = tasks.id and task_mutations.operation in ('create', 'fork')
      and task_mutations.fork_outcome is distinct from 'not-committed')
), counted(name, value, people) as (
  select 'musubi_usage_new_events', count(*), count(distinct person) from made
  union all select 'musubi_usage_new_tasks', count(*), count(distinct person) from task
) select name, '{}'::jsonb as labels, value::float8 as value, people::float8 as people from counted`;

/**
 * The hours of a week add up to its seven days of `new_events`. Without a small
 * day to protect, the total is known; with one, an hour stays out for it.
 */
const newPeopleAndHours = (start: number, end: number) => sql`with ${people()}, ${made(start, end)},
own as (
  select person, created_at, created_at at time zone 'UTC' at time zone zone as local from made
), small_day as (
  select 1 from own group by date_trunc('day', created_at) having count(distinct person) < ${SMALLEST_GROUP}
) select 'musubi_usage_new_people' as name, '{}'::jsonb as labels, count(*)::float8 as value, count(*)::float8 as people, false as "leftOutBeside"
    from people where created_at >= ${at(start)} and created_at < ${at(end)}
  union all select 'musubi_usage_created_events_by_hour', jsonb_build_object('hour', to_char(local, 'HH24')), count(*)::float8, count(distinct person)::float8,
    exists (select 1 from small_day) from own group by 2`;

/**
 * Planned time is the clock on the wall: the event's own, else that of whoever
 * created it. A sync may have moved an event that reached a provider and was
 * changed since, so only its first version counts.
 */
const planned = (start: number, end: number) => sql`with ${people()},
nearby as materialized (
  select people.id as person, coalesce((events.time_model->>'startLocal')::timestamp, events.start_at at time zone 'UTC' at time zone people.zone) as local
  from events join people on people.id = events.creator_id
  where events.start_at >= ${at(start - 2 * DAY_MS)} and events.start_at < ${at(end + 2 * DAY_MS)}
    and not events.is_all_day and events.deleted_at is null and not events.is_canceled
    and events.recurrence is null and events.series_id is null and ${createdHere()}
    and (events.revision = 1 or not (exists (select 1 from external_events where external_events.event_id = events.id)
      or exists (select 1 from event_outbox where event_outbox.event_id = events.id)))
), held as (
  select * from nearby where local >= ${at(start)} and local < ${at(end)}
), counted(name, labels, value, people) as (
  select 'musubi_usage_planned_events_by_hour', jsonb_build_object('hour', to_char(local, 'HH24')), count(*), count(distinct person) from held group by 2
  union all select 'musubi_usage_planned_events_by_weekday', jsonb_build_object('weekday', to_char(local, 'dy')), count(*), count(distinct person) from held group by 2
) select name, labels, value::float8 as value, people::float8 as people from counted`;

const providerWrites = (start: number, end: number) => sql`with ${people()},
write as (
  select provider, status, user_id from event_outbox where created_at >= ${at(start)} and created_at < ${at(end)}
  union all select provider, status, user_id from task_outbox where created_at >= ${at(start)} and created_at < ${at(end)}
) select 'musubi_usage_provider_writes' as name, jsonb_build_object('provider', provider, 'result',
    case when status in ('completed', 'not-needed') then 'done' when status = 'conflict' then 'conflict'
      when status in ('not-written', 'blocked') then 'failed' when status = 'cancelled' then 'cancelled' else 'open' end) as labels,
  count(*)::float8 as value, count(distinct user_id)::float8 as people
  from write join people on people.id = write.user_id group by 2`;

/** An answer and a reminder keep only their last change, so a late count would miss some. */
const features = (start: number, end: number) => sql`with ${people()}, ${made(start, end)},
used(feature, person) as (
  select 'events', person from made
  union all select 'tasks', actor_id from task_mutations where created_at >= ${at(start)} and created_at < ${at(end)}
  union all select 'rsvp', event_users.user_id from event_users join events on events.id = event_users.event_id
    where event_users.user_id <> events.creator_id and event_users.updated_at >= ${at(start)} and event_users.updated_at < ${at(end)}
  union all select 'reminders', user_id from event_reminders where updated_at >= ${at(start)} and updated_at < ${at(end)}
) select 'musubi_usage_feature_people' as name, jsonb_build_object('feature', feature) as labels,
  count(distinct person)::float8 as value, count(distinct person)::float8 as people
  from used join people on people.id = used.person group by feature`;

/**
 * Counts the UTC day or week that ends at `end`, on a connection of its own, in
 * one read-only snapshot. A late count (`onTime` false) leaves out the numbers
 * the database can tell only right after the period.
 */
export async function countUsage(period: UsagePeriod, end: Date, onTime: boolean): Promise<UsageCount[]> {
  const pool = new Pool({ connectionString: config.db.databaseUrl, max: 1, connectionTimeoutMillis: 5_000,
    query_timeout: USAGE_STATEMENT_LIMIT_MS + 5_000, application_name: "musubi-usage" });
  // A lost connection fails the statement that runs on it.
  pool.on("error", () => {});
  try {
    const until = end.getTime();
    const from = until - PERIOD_MS[period];
    const statements: SQL[] = period === "day"
      ? [...(onTime ? [seenPeople(from)] : []), sharingAndConnections(), newItems(from, until), providerWrites(from, until)]
      : [...(onTime ? [seenInWeek(from), returningPeople(from), features(from, until)] : []), newPeopleAndHours(from, until), planned(from, until)];
    return await drizzle(pool).transaction(async (tx) => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(USAGE_STATEMENT_LIMIT_MS)}, true)`);
      const counts: UsageCount[] = [];
      for (const statement of statements) counts.push(...(await tx.execute<UsageCount>(statement)).rows);
      return counts;
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  } finally {
    await pool.end();
  }
}
