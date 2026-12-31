# Event delivery receipts

`GET /api/v1/events/:eventId/delivery` requires the existing authenticated client
version gate. The response uses `EventDeliverySchema` from `@musubi/types` and is
`private, no-store`. It is reconstructed from PostgreSQL on every request; request
success, process memory and optimistic client state are not delivery evidence.

## Visibility

- A current calendar member sees only destinations on calendars they can access
  and to which the event is currently linked. Membership in one calendar does not
  expose the event's other private destinations.
- A destination owner can also read their own retained receipts after an unlink,
  event purge or connection removal. Private payloads, provider snapshots, account
  identifiers, resource addresses, ETags and raw error messages are never returned
  in the status response. The owner-only conflict preview below carries the
  freshly observed ETag solely as an opaque confirmation guard.
- Authorization and status are read in one read-only, repeatable-read transaction.
  A revoked membership applies on the next request. Inaccessible and absent
  events both return 404; receipt ownership alone does not expose the current
  event revision.

## Meaning

Each target has an opaque connection-generation `targetId`, local `calendarId`,
provider, and `connected`/`owned` flags. These flags describe the destination, not
permission to mutate it. Every future action must authorize independently.

`operationId`, `action`, `revision` and `status` describe the first unresolved
operation for that destination. Thus a blocked write followed by a queued edit
remains visibly blocked. A cancelled predecessor is also reported when a queued
successor still depends on it: cancellation does not satisfy the worker's
completed/not-needed prerequisite. If there is no unresolved operation, they describe its
latest receipt. `latestRevision` additionally identifies the latest queued or
settled local revision. `retryAt` is a scheduler due time, not a delivery promise.

`completed` confirms only the reported operation/revision. It does not assert
that all targets, unseen private targets, or a newer local revision were delivered.
There is deliberately no global `synchronized` boolean. `unknown` means the current
destination has no outbound receipt, as with historical imports; a mapping alone
cannot manufacture a successful receipt. An empty target list does not confirm any
remote write. `localRevision` is null when only retained receipts are accessible.

Replacing a connection produces a distinct target. A previous generation's
receipt cannot confirm the replacement. Removed generations remain visible only
to their receipt owner, with `connected: false` and no current calendar name.

The optional `issue` is a bounded display reason, including reconnect, denied or
unsupported writes. Raw provider errors are never included. Historical generic
errors remain generic; they cannot be relabeled as a known reconnect requirement.

## Explicit retry

`POST /api/v1/events/:eventId/delivery/:operationId/retry` accepts no operation
changes. It checks the receipt owner, current calendar ownership/membership and
the exact live provider/account/calendar connection generation inside the
calendar lifecycle and event transaction. A matching read receipt is not action
authorization. Unknown/foreign operations return 404; disconnected/cancelled,
conflicting or predecessor-blocked operations return 409 with a bounded code.

Admission returns 202 and the current `EventDeliverySchema`. It does not confirm
a remote write. Existing completed operations and active leases are idempotent;
an active lease is never reset. The accepted payload, remote baseline, identity,
uncertainty and persisted Retry-After are retained. Legacy `unconfirmed` status
also forces reconciliation even if its stored uncertainty flag is false.

The existing dispatcher receives a best-effort immediate wakeup after commit;
the existing scheduler recovers persisted work after process termination. The
worker claims due operations, rechecks provider permissions and uses the same
lost-response reconciliation and conditional writes. Manual retry cannot shorten
a provider delay. With automatic external sync disabled, future-due work still
requires a later explicit retry or re-enabling the scheduler. Completion emits
the existing `external_sync` invalidation to the receipt owner and current members.

Retry never resolves a retained remote conflict or authorizes an overwrite.

## Discarding an unsent change

A target carries `discard: { revision, effect, drops }` when its change can be
dropped. One rule, `eventDiscardPlan` in `packages/db`, decides both the offer and
the request, so a client only shows what the server offers. `effect` says what
happens to the event:

| Effect | Change | Result |
| --- | --- | --- |
| `revert` | an edit | the event takes the calendar's version |
| `restore` | a delete or a cancellation | the event comes back |
| `move-back` | a move to another calendar | the event returns to the calendar it left |
| `remove` | a new event | the event is removed; it was never sent |

`drops` names the fields whose saved changes go, or is null when they are not known.

`POST /api/v1/events/:eventId/delivery/:operationId/discard` takes
`{ expectedRevision }` with the offered revision and answers with the current
`EventDeliverySchema`. The calendar is read before anything changes, unless nothing
of a new event was ever sent. One transaction then checks the rule and what it was
based on again, settles the change as `not-needed` / `change-discarded` and applies
what was read through the path of a pull. Nothing is written to that calendar and no
guest is told anything. The target reports `discarded: true` until a newer change.

- A repeated request answers 200 with the current state and changes nothing.
- 409 `event-discard-stale`: the event, the change or the calendar is no longer what
  the offer was made for, or the change may have been sent.
- 503 `event-discard-unavailable`: the calendar could not be read. The change is kept.
  A 404 for the event counts as deleted only when the calendar itself still answers
  for this account; a calendar that is gone or no longer shared says nothing about it.
- 404: the change belongs to another person.

It is not offered when the result could not be true:

- the change is waiting, going out, unconfirmed or may have reached the provider;
- another change of the same event or series waits in that calendar;
- the person may no longer edit the calendar, or its connection was replaced;
- the calendar is not the event's origin, or the event has none recorded;
- a series was split, or half of a move was already sent;
- a move left several calendars, or was saved before `previousCalendars` was stored;
- a new event is in several calendars;
- the change has a saved form this version cannot read.

A discarded change of one occurrence that the calendar never set apart leaves the
slot to the series. A later exception or edit for that slot takes the same local
event again.

## Explicit conflict resolution

`GET /api/v1/events/:eventId/delivery/:operationId/conflict` is an owner-only,
read-only preview. It reads the current remote object through the actual adapter
and compares it with the latest saved Musubi content for this destination. Its
`EventDeliveryConflictSchema` includes that content, the remote common fields,
local revision, latest operation ID, remote ETag and whether resolution is safe.
No account or remote resource address is accepted from the client or returned in
the preview. Missing private event access after unlink exposes only the retained
deletion intent, not later private edits to the event.

`POST /api/v1/events/:eventId/delivery/:operationId/resolve` accepts
`ResolveEventDeliveryRequestSchema`: a fresh mutation UUID and the exact preview's
local revision, latest operation ID, remote existence and ETag. It reloads local
authorization/state, repeats the provider read and preflight, then commits a new
durable intent. Its 202 response is admission, not delivery confirmation. Reusing
the same mutation identity with the same confirmation is idempotent; changing its
meaning or confirming an outdated preview returns 409.

Resolution applies the **latest saved target state**. It archives the superseded
unresolved chain as cancelled and retains its original payloads and snapshots;
the new intent records which operations it replaces. It never changes local event
content or drops an unsaved client draft. The client must explain that later queued
saved edits are included, show the preview and require an explicit confirmation.

The transaction uses lifecycle → mutation identity → remote identity → event →
outbox locks. It rechecks ownership, live connection generation, local revision,
latest operation, the complete pending-state snapshot, mapping and deletion
observation. A retry that becomes uncertain during the provider read invalidates
the proof even when the local revision and operation IDs did not change. Active
attempts are not superseded. A newer pull deletion also invalidates the proof;
each deletion observation has its own UUID version, independent of timestamp
precision. Provider network calls never run inside this transaction.

For an existing remote object, the owner accepts its freshly read version as the
new mapping baseline; the replacement is a conditional update/delete. The worker
reads/preflights again and retains `If-Match` protection against another remote
edit after confirmation. Already matching content, or a verified missing deleted
resource, needs only acknowledgement. Provider-owned fields stay with the existing
preserving patch serializers. An older deletion observation may be superseded
only with fresh evidence and the same observation CAS.

A missing event counts as absent only when the calendar itself still answers this
account and a second read misses the event too. A calendar the account lost
returns 404 for every event. This proof guards the preview, the resolution and
every deletion that settles on a missing event. Without it the resolution is
unavailable and the deletion stays open.

A missing former update target can be explicitly recreated with a new stable
create identity. **Absence after an ambiguous create cannot authorize another
identity or a claimed deletion**: the old request might still arrive remotely.
Unmarked legacy creates and unsupported Graph create-conflict resolution remain
unavailable. Weak/missing remote validators, unreadable objects, forbidden writes
and unsafe recurrence operations do not gain an overwrite path. Existing provider
capability restrictions still apply. Provider work has a 12-second response
deadline, including an OAuth refresh that does not itself honor the abort signal.

Both client integrations remain subsequent K09 work; K09 stays open until their
acceptance scenarios pass.

## Evidence

`apps/api/src/handlers/event_delivery.integration.test.ts` exercises the real
authenticated HTTP handler and disposable PostgreSQL: per-target mixed outcomes,
blocked predecessor visibility, untracked imports, private destination and payload
isolation, membership revocation, fresh API instance reads, replacement generations
and retained unconfirmed deletion after event purge. Retry cases cover ownership,
connection/capability replacement, concurrent requests, active leases, immutable
payload/baseline, Retry-After, uncertainty and conflict refusal. It runs in
`test:db:events`. The worker integration additionally verifies explicit recovery
after a lost response, a still-denied permission, restored permission and 429.

`apps/api/src/sync/event_discard.integration.test.ts` and its `_caldav` and
`_outlook` siblings discard real changes against local provider fixtures and
disposable PostgreSQL. They run in `test:db:operation-admission`.

`apps/api/src/sync/event_resolution_absence.integration.test.ts` takes the calendar
away before, during and after a conflict on Google, CalDAV and Outlook fixtures
and checks that no copy appears and no deletion is reported early. It runs in
`test:db:operation-admission`.

`apps/api/src/handlers/event_resolution.integration.test.ts` uses authenticated
HTTP, disposable PostgreSQL and actual Google/CalDAV adapters against local HTTP
fixtures. It covers stale local/remote proof rejection, conditional-write races,
archived queues, unchanged local drafts, repeated confirmation, create recovery,
retained deletes, read-only matching acknowledgement, mapping/deletion observation
CAS, preserving CalDAV fields/components and a stuck Google OAuth refresh. The
ambiguous-create race found by independent DB review and the OAuth deadline found
by independent API review both have regressions. It runs in `test:db:events`.


## Discovering unfinished deliveries after restart

`GET /api/v1/event-deliveries?cursor=<event UUID>` is authenticated and
`private, no-store`. It returns `{ items: [{ eventId, savedTitle }], nextCursor }`
with at most 25 distinct events per page. Pass `nextCursor` for the next page;
null means the end of that read. Refresh starts at the first page. UUID order
survives retry timestamp changes; concurrent new work can require a refresh.
This is discovery, not a delivery confirmation or a cross-request snapshot.

Only the caller's own unfinished receipts qualify, including final cancelled
operations and retained deletes whose local event no longer exists. A completed
replacement removes its archived cancellation from the list. Shared calendar
membership does not expose another owner's inbox. `savedTitle` comes from an
owned unfinished intent, never newer event content after unlink/access loss.
No account IDs, remote addresses, snapshots, descriptions or raw errors are
returned. Opening an item loads the existing authorized per-event status;
resolution and retry still perform their full authorization independently.

Migration `0062_event_delivery_inbox` adds a partial owner/event index; it does
not rewrite receipts. The authenticated HTTP/DB regression covers isolation,
retained deletes after a new API instance, immutable saved titles, duplicate
calendars, cursor validation, pagination during retry, and completed resolution
of a cancelled operation. The UI integration is the following K09 slice.


## Web entry points

Open **Delivery details** from an event preview to inspect its saved destinations.
Open **Connections → Unfinished deliveries** to discover your retained operations,
including local deletions. The list and detail are server reads; an optimistic
calendar row is never promoted into provider confirmation. Query keys include
origin, user and federation connection, and SSE/reconnect invalidates delivery
queries. A refused or failed status refresh hides cached actions.

**Review changes** loads a separate, fixed local/remote comparison. Cancel has
initial focus. **Apply saved changes**, **Recreate remote copy** or **Delete remote
copy** sends only the confirmation guards and mutation UUID. A network retry uses
the same UUID; a 409 closes the stale comparison and requires another read.
These actions do not modify an open event editor's draft. Client rendering tests
exercise the real resource transport, and browser tests cover light/desktop and
dark/narrow views, focus, cancellation, confirmation, reload and accessibility.
Native client integration is still pending in K09.


## Native entry points

The event detail's **Delivery details** action opens the same per-target receipts.
**Sync a Calendar → Unfinished deliveries** discovers the current account's owned
operations on its home server. Federation identifies a separate shadow user;
this is not the local account history of an owner on a connected server. An
existing federated event's detail still routes through its exact connection.

The modal mounts by server/user/connection/event identity and keeps content only
in memory. Older responses and native confirmation callbacks after unmount do
not update or submit the new account's state. SSE, reconnect and foreground
refresh read current receipts; list refresh retains the loaded page count.
Response schemas are strict even in production. Incomplete legacy responses
show an unavailable state instead of unchecked confirmation.

A fixed comparison precedes the platform's existing Cancel-first native
confirmation. A lost response retains the same mutation UUID; 409 requires a new
comparison. Neither retry nor resolution edits the event store or composer.
Tests execute actual modal/caller/API/Alert and stream callbacks with native host
and animation seams mocked. Physical-device rendering and live provider tests
remain separate evidence, not implied by these callback tests.
