# EVENT outbox worker

K08b adds recovery to the persisted K07 intents and K08a create identities. This
is at-least-attempted delivery with provider-specific reconciliation, not a
distributed transaction or an exactly-once claim.

Current generic EVENT recovery scope reviewed for **v0.2.2 on 2026-10-05**.
Specialized organizer, recurrence and RSVP journals have their own conditional
write, dispatch-marker and acknowledgement rules; they do not inherit permission
to resend from the generic recovery description below. See the
[capability matrix](../../packages/docs/src/content/docs/operations/capabilities.mdx)
for their supported scopes and separate acceptance status.

The request path and background tick call one dispatcher. The existing API
process runs a non-overlapping tick every 15 seconds, at most 40 candidates and
four concurrent deliveries. Disabling external sync disables background ticks.
An unsuccessful predecessor blocks later operations on its original connection
generation. Older revisions can be acknowledged only when the persisted target
successor chain covers the newer local revision. A completed predecessor can
advance the captured validator; it cannot replace a newer accepted inbound one.

Claims use `FOR UPDATE SKIP LOCKED`, a random token and a 120-second lease.
Provider work has a 45-second deadline, cancellation signals and lease renewal.
Expired attempts enter reconciliation. Completion checks the token and actual
wall-clock lease under locks, then commits the provider mapping and receipt in
one transaction. An expired or displaced worker cannot acknowledge another
attempt, including after waiting for a DB lock. No HTTP runs in that transaction.

- Create recovery verifies K08a operation identity and projected content.
  Missing Google/CalDAV objects may be retried with the same conditional identity.
  Missing Graph objects after an ambiguous attempt remain blocked; no unbounded
  `transactionId` retention is assumed. Ambiguous legacy unmarked creates block.
- Update recovery reads current content. The captured strong ETag permits a
  conditional retry for Google/CalDAV; bounded Outlook personal title/notes/location
  PATCH preserves its exact accepted native weak `@odata.etag` instead. Matching
  intended projected content permits acknowledging the observed result. Other
  content is a conflict. A fresh ETag alone never rebases an edit. Outlook's
  generic writer still refuses time, meetings, recurrence and shared-calendar
  writes; specialized journal paths remain separate.
- Delete recovery accepts observed absence. Google/CalDAV require the accepted
  strong ETag before retrying a surviving resource; a changed resource conflicts.
  Outlook personal DELETE instead uses the owner's explicitly accepted
  non-atomic fresh permission/kind/version preflight: live Graph ignored stale
  `If-Match`. An ambiguous Outlook deletion only reads afterward, even if the
  surviving version is unchanged. A new, explicitly confirmed current comparison
  may create a fresh delete intent that sends once; retry/crash of that intent
  again uses read-only recovery. This is not CAS or permission for unconditional
  retries. [Guarded-delete evidence](../audits/outlook-guarded-delete-20260921.md).
- Transient failures back off with jitter and respect `Retry-After`. Permission,
  reconnect and unsupported writes block. Unconfirmed operations retain their
  ambiguity even while waiting for the next reconciliation attempt.
- A new sign-in of the account queues what stopped for want of one, events and
  tasks alike, in the transaction that stores the sign-in. The change is sent
  against the version it was made against: a provider item changed since then
  ends as a visible conflict, and a change that may have been written is only
  reconciled. A sign-in that lands while an attempt is being refused queues it
  once more. An Outlook request to guests that was never sent stays cancelled.
- A stopped change that mails people (a meeting's guests, or the organizer who
  gets a response) does not go out by itself once it is older than 24 hours or
  its event is over, for a series its last occurrence. It stays blocked until
  the person sends it with Retry. One whose request was dispatched is reconciled
  whatever its age. A pull that ran while a meeting change was held does not
  refuse the Retry: the change goes out when the provider item is still the
  version it was made against, and ends as a visible conflict when it is not.
- The person's next edit of the meeting takes a held Google or CalDAV update
  along: one write has the fields of both, the newer value where both changed
  one, and the held row ends as `not-needed` (`sent-with-newer-edit`). A
  cancellation goes out alone and ends the held update the same way. The newer
  edit is refused as before when the event is over, or when the held update was
  dispatched, may have been written, or the provider item changed since.
- The person's newer response replaces a held one: one write with the newest
  answer, and the held row ends as `not-needed` (`replaced-by-newer-response`),
  also when the event is over. A held answer to an Outlook series is replaced
  from any of its occurrences, but an answer to one occurrence and one to the
  series do not replace each other. The newer response is refused as before when
  a request of the held one was started or the provider item changed since.
- A changed calendar access is not ended by signing in. The next edit retires
  the stopped update (`superseded-admission-generation`) and also writes the
  event fields it had not sent, unless the event's privacy changed.

Pull holds the event lock before inspecting outbound state. An accepted old
ETag is a no-op. Own in-flight echo preserves newer local content; other incoming
content is retained in `remote_snapshot` as a conflict before the cursor advances.
Create operation markers are scoped to the original provider/account/calendar
connection and deterministic resource identity where available, preventing an
unmapped echo from creating a second Musubi event. Late echoes of removed local
identities are retained without resurrecting them. Echo snapshots also retain
provider-owned metadata that is not accepted into the local projection.

`external_event_tombstones` retains unmapped delete addresses, including opaque
Graph IDs. A resource-identity fence serializes these observations with first
mapping acceptance. A delete arriving before create ACK therefore cannot be
skipped by the cursor and followed by a false successful create receipt. The
connection owns these tombstones and removes them on disconnect. Like create
receipts, they are not pruned while that connection can have ambiguous work.

Authoritative inbound changes append derived-target intents in their own local
transaction. The originating provider is excluded. Non-origin authority rules
remain intact. Calendar removal cancels unfinished jobs, preserving whether a
request was already ambiguous. Already-sent HTTP cannot be rolled back by a
disconnect; an old result cannot recreate the removed mapping or target.
Successful derived deletes remove their accepted mappings. A subsequent
authoritative revival enqueues a new create identity after that delete rather
than attempting to update its removed resource.

Recovery compares the adapter's serialized projection, persisted before the
attempt, including CalDAV second precision, all-day date boundaries, Graph text
normalization and recurrence serialization. It does not compare raw local
timestamps against a lossy provider representation.

`musubi_event_outbox_operations` and `musubi_event_outbox_oldest_seconds` expose
bounded provider/state labels. Payloads and snapshots remain private DB records,
never log fields or metric labels. Owner deletion cascades them. The hourly
cleanup (`purgeFinishedRecords`) deletes rows that finished more than 30 days
ago. It keeps the whole history of an event with an unfinished change, every row
such a change refers to, a cancelled change whose end is not known, an update
retired unsent until later written changes cover all of its fields, and the
create of a copy outside the event's home while that copy is mapped: later echoes
and ambiguous retries still need that create identity. The last change of a
disconnected calendar stays too, with its text while the event exists: no action
ends that notice, and only it says that the calendar's copy may differ.

What the purge keeps of an event or task deleted more than 30 days ago loses its
text: `removeDeletedContent` takes title, notes, place and people out of the
event, its delivery rows, snapshots and saved provider state, and marks the rows
`contentRemoved`. Ids, addresses, versions, times and states stay, so a waiting
delete still goes out; the version alone then decides whether the remote copy
changed. A create or update without its text is never sent: the worker only looks
up whether it was written. An occurrence deleted from a CalDAV series that stays
keeps its text while a change of the whole series is unfinished, and so does one
half of an open split whose other half stays: they belong to an event the person
still has. A row that cannot be read is kept, named in the log by table and id,
and the run ends as failed after everything else was cleaned.

Validation uses disposable PostgreSQL and local HTTP fixtures: lost create
responses with all three adapters, restart and two claimers, pending echo before
mapping, lease expiry during lock wait, timeout after commit, retry delay,
permission refusal, queued create/update/delete, update reconciliation,
retained pull conflict, authoritative fan-out and disconnect cancellation.
K15 live-account compatibility remains a separate gate. K09 adds client-visible
delivery state and explicit resolution; background delivery does not manufacture
successful receipts for blocked/conflicting operations.

## Finding updates retired without being sent

Releases up to 0.2.26 also retired a stopped update after a new sign-in, and the
newer edit wrote only its own fields. This read-only query counts the fields that
no later change of the event covers. It returns counts only, no content:

```sql
begin transaction read only;
with fields(field) as (
  values ('title'), ('description'), ('location'), ('start'), ('end'), ('isAllDay'), ('recurrence')
), unsent as (
  select r.id, r.provider, r.event_id, f.field, r.payload->'event'->>f.field as wanted
  from event_outbox r cross join fields f
  where r.action = 'update' and r.status = 'cancelled' and r.error_code = 'superseded-admission-generation'
    and (jsonb_typeof(r.payload->'patch') is distinct from 'object' or r.payload->'patch' ? f.field)
    and not exists (
      select 1 from event_outbox n
      where n.event_id = r.event_id and n.external_calendar_link_id = r.external_calendar_link_id
        and n.revision > r.revision and n.status <> 'cancelled'
        and (n.action <> 'update' or jsonb_typeof(n.payload->'patch') is distinct from 'object' or n.payload->'patch' ? f.field))
), compared as (
  select u.*, case
    when e.id is null or e.deleted_at is not null then 'event deleted'
    when (case u.field
      when 'title' then e.name is not distinct from u.wanted
      when 'description' then coalesce(e.description, '') = coalesce(u.wanted, '')
      when 'location' then coalesce(e.location, '') = coalesce(u.wanted, '')
      when 'start' then e.start_at = u.wanted::timestamptz at time zone 'UTC'
      when 'end' then e.end_at = u.wanted::timestamptz at time zone 'UTC'
      when 'isAllDay' then e.is_all_day = coalesce(u.wanted::boolean, false)
      when 'recurrence' then coalesce(e.recurrence, '') = coalesce(u.wanted, '') end)
    then 'Musubi still shows it' else 'only the ended row holds it' end as state
  from unsent u left join events e on e.id = u.event_id
)
select provider, field, state, count(distinct event_id) as events, count(distinct id) as changes
from compared group by provider, field, state order by provider, field, state;
rollback;
```

`Musubi still shows it` means the event holds the value: changing that field in
Musubi sends it. `only the ended row holds it` means a later pull replaced the
value, so it exists only in the ended row. The cleanup of finished deliveries
keeps that row until later written changes cover all of its fields. The
query does not read the provider, so a value entered there by hand is counted too.
Tasks are not affected: every task write holds the whole task.
