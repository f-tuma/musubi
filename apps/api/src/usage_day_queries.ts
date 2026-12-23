// What the daily usage statistics count in the database. Every statement
// returns totals only, together with how many people are behind each of them.
import { Pool } from "pg";
import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { config } from "@musubi/config";
import { awaitsConversion } from "@musubi/db";
import { clientFamilySql } from "./product_metrics";
import type { UsageLabels, UsageName } from "./usage_numbers";

export type UsageCount = { name: UsageName; labels: UsageLabels; value: number; people: number };

const DAY_MS = 24 * 60 * 60 * 1000;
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
 * (`session.updateAge`). So this counts from the start of a day and has no end:
 * who was seen that day and again just after midnight must not disappear.
 */
const seenPeople = (end: number) => sql`with ${people()},
seen as materialized (
  select people.id, people.created_at, session.updated_at as seen_at, ${clientFamilySql(sql`session.user_agent`, "client")} as client
  from session join people on people.id = session.user_id
  where session.updated_at >= ${at(end - 7 * DAY_MS)} and ${clientFamilySql(sql`session.user_agent`, "client")} <> 'bot'
), joined as (
  select case when created_at >= ${at(end - 7 * DAY_MS)} then '1-6' when created_at >= ${at(end - 30 * DAY_MS)} then '7-29' else '30-89' end as ago,
    exists (select 1 from seen where seen.id = people.id and seen.seen_at >= people.created_at + interval '1 day') as returned
  from people where created_at >= ${at(end - 90 * DAY_MS)} and created_at < ${at(end - DAY_MS)}
), counted(name, labels, people) as (
  select 'musubi_usage_active_people', jsonb_build_object('window', 'day'), count(distinct id) from seen where seen_at >= ${at(end - DAY_MS)}
  union all select 'musubi_usage_active_people', jsonb_build_object('window', 'week'), count(distinct id) from seen
  union all select 'musubi_usage_active_people_by_client', jsonb_build_object('client', client), count(distinct id) from seen group by client
  union all select 'musubi_usage_joined_people', jsonb_build_object('joined_days_ago', ago, 'seen', case when returned then 'yes' else 'no' end), count(*) from joined group by ago, returned
) select name, labels, people::float8 as value, people::float8 as people from counted`;

const peopleAndSharing = (start: number, end: number) => sql`with ${people()},
shared as materialized (
  select calendar_id, count(*) as members from calendar_members group by calendar_id having count(*) >= 2
), connected as (
  select external_calendars.provider, people.id,
    bool_or(coalesce(account.sync_status = 'reconnect_required', false)) as broken
  from external_calendars join people on people.id = external_calendars.user_id
  left join account on account.user_id = people.id and account.provider_id = external_calendars.provider
  where not external_calendars.disabled and external_calendars.provider in ('google', 'microsoft', 'caldav')
  group by external_calendars.provider, people.id
), counted(name, labels, value, people) as (
  select 'musubi_usage_new_people', '{}'::jsonb, count(*), count(*) from people where created_at >= ${at(start)} and created_at < ${at(end)}
  union all select 'musubi_usage_sharing_people', '{}'::jsonb, count(distinct people.id), count(distinct people.id)
    from shared join calendar_members using (calendar_id) join people on people.id = calendar_members.user_id
  union all select 'musubi_usage_shared_calendars',
    jsonb_build_object('members', case when members = 2 then '2' when members <= 5 then '3-5' else '6+' end),
    count(distinct shared.calendar_id), count(distinct people.id)
    from shared join calendar_members using (calendar_id) join people on people.id = calendar_members.user_id group by 2
  union all select 'musubi_usage_connected_people',
    jsonb_build_object('provider', provider, 'state', case when broken then 'reconnect_required' else 'active' end),
    count(*), count(*) from connected group by provider, broken
) select name, labels, value::float8 as value, people::float8 as people from counted`;

/**
 * An item came from a provider when it is mapped to one and Musubi never asked
 * the provider to create it. An exception to a series is part of the series.
 */
const created = (start: number, end: number) => sql`with ${people()},
made as materialized (
  select people.id as person, events.created_at, people.zone,
    exists (select 1 from external_events where external_events.event_id = events.id)
      and not exists (select 1 from event_outbox where event_outbox.event_id = events.id and event_outbox.action = 'create') as imported
  from events join people on people.id = events.creator_id
  where events.series_id is null and events.created_at >= ${at(end - 28 * DAY_MS)} and events.created_at < ${at(end)}
), own as (
  select person, created_at at time zone 'UTC' at time zone zone as local from made where not imported
), task as (
  select people.id as person,
    exists (select 1 from external_tasks where external_tasks.task_id = tasks.id)
      and not exists (select 1 from task_outbox where task_outbox.task_id = tasks.id and task_outbox.action = 'create') as imported
  from tasks join people on people.id = tasks.creator_id
  where tasks.created_at >= ${at(start)} and tasks.created_at < ${at(end)}
), counted(name, labels, value, people) as (
  select 'musubi_usage_new_events', jsonb_build_object('origin', case when imported then 'provider' else 'musubi' end), count(*), count(distinct person)
    from made where created_at >= ${at(start)} group by imported
  union all select 'musubi_usage_new_tasks', jsonb_build_object('origin', case when imported then 'provider' else 'musubi' end), count(*), count(distinct person)
    from task group by imported
  union all select 'musubi_usage_created_events_by_hour', jsonb_build_object('hour', to_char(local, 'HH24')), count(*), count(distinct person) from own group by 2
  union all select 'musubi_usage_created_events_by_weekday', jsonb_build_object('weekday', to_char(local, 'dy')), count(*), count(distinct person) from own group by 2
  union all select 'musubi_usage_feature_people', '{"feature":"events"}'::jsonb, count(distinct person), count(distinct person) from own
) select name, labels, value::float8 as value, people::float8 as people from counted`;

/** Planned time is the clock on the wall: the event's own, else that of whoever has it in their calendar. */
const planned = (start: number, end: number) => sql`with ${people()},
held as materialized (
  select people.id as person, coalesce((events.time_model->>'startLocal')::timestamp, events.start_at at time zone 'UTC' at time zone people.zone) as local
  from events join people on people.id = events.creator_id
  where events.start_at >= ${at(end - 30 * DAY_MS)} and events.start_at < ${at(end + 2 * DAY_MS)}
    and not events.is_all_day and events.deleted_at is null and not events.is_canceled
    and events.recurrence is null and events.series_id is null
), month as (
  select * from held where local >= ${at(end - 28 * DAY_MS)} and local < ${at(end)}
), counted(name, labels, value, people) as (
  select 'musubi_usage_planned_events_by_hour', jsonb_build_object('hour', to_char(local, 'HH24')), count(*), count(distinct person) from month group by 2
  union all select 'musubi_usage_planned_events_by_weekday', jsonb_build_object('weekday', to_char(local, 'dy')), count(*), count(distinct person) from month group by 2
  union all select 'musubi_usage_events_held', '{}'::jsonb, count(*), count(distinct person) from month where local >= ${at(start)}
) select name, labels, value::float8 as value, people::float8 as people from counted`;

const writesAndFeatures = (start: number, end: number) => sql`with ${people()},
write as (
  select provider, status, user_id from event_outbox where created_at >= ${at(start)} and created_at < ${at(end)}
  union all select provider, status, user_id from task_outbox where created_at >= ${at(start)} and created_at < ${at(end)}
), used(feature, person) as (
  select 'tasks', actor_id from task_mutations where created_at >= ${at(end - 28 * DAY_MS)} and created_at < ${at(end)}
  union all select 'rsvp', event_users.user_id from event_users join events on events.id = event_users.event_id
    where event_users.user_id <> events.creator_id and event_users.updated_at >= ${at(end - 28 * DAY_MS)} and event_users.updated_at < ${at(end)}
  union all select 'reminders', user_id from event_reminders where updated_at >= ${at(end - 28 * DAY_MS)} and updated_at < ${at(end)}
), counted(name, labels, value, people) as (
  select 'musubi_usage_provider_writes', jsonb_build_object('provider', provider, 'result',
    case when status in ('completed', 'not-needed') then 'done' when status = 'conflict' then 'conflict'
      when status in ('not-written', 'blocked') then 'failed' when status = 'cancelled' then 'cancelled' else 'open' end),
    count(*), count(distinct user_id)
    from write join people on people.id = write.user_id group by 2
  union all select 'musubi_usage_feature_people', jsonb_build_object('feature', feature), count(distinct person), count(distinct person)
    from used join people on people.id = used.person group by feature
) select name, labels, value::float8 as value, people::float8 as people from counted`;

/**
 * Counts the UTC day that ends at `end`, on a connection of its own, in one
 * read-only snapshot. Without `withActive` it leaves out who was seen, which
 * the session rows can say only right after the day.
 */
export async function countUsageDay(end: Date, withActive: boolean): Promise<UsageCount[]> {
  const pool = new Pool({ connectionString: config.db.databaseUrl, max: 1, connectionTimeoutMillis: 5_000,
    query_timeout: USAGE_STATEMENT_LIMIT_MS + 5_000, application_name: "musubi-usage" });
  // A lost connection fails the statement that runs on it.
  pool.on("error", () => {});
  try {
    const until = end.getTime();
    const from = until - DAY_MS;
    const statements: SQL[] = [
      ...(withActive ? [seenPeople(until)] : []),
      peopleAndSharing(from, until), created(from, until), planned(from, until), writesAndFeatures(from, until),
    ];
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
