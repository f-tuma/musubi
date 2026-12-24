# Design

## The machine (`packages/optimistic`)

`view = newest server document + unconfirmed changes, in order`. Only server answers write
documents. A change is never undone, it only leaves the list.

A change is `queued`, `sending`, `unanswered` or `accepted` while it is shown, and `conflict`,
`gone` or `refused` once it is a draft. It leaves when a document of the accepted revision is
there. `view(state, entity, held)` takes the document the caller holds, so the new document and
the change it contains trade places in one render.

| State | Event | Next |
| --- | --- | --- |
| queued | its entity has no open request | sending |
| sending | accepted | accepted |
| sending | refused | refused |
| sending | conflicted, other fields | sending, new key and new base (three times, then conflict) |
| sending | conflicted, same field | conflict |
| sending | conflicted, entity deleted | gone |
| sending | conflicted, but the server already holds the value | accepted |
| sending | lost | sending once more with the same key, then unanswered |
| unanswered | resume (the person asked) | sending with the same key |
| unanswered | confirmed (the session), not before `Retry-After` | sending with the same key |
| unanswered | reconnected, after up to 2 s and not before `Retry-After` | sending with the same key |
| unanswered | signal, once the change has rested | sending with the same key |
| unanswered | signal before that | unanswered, and sent when the pause ends |
| accepted | a document of that revision | left |
| conflict | insist | sending |
| conflict, gone, refused | dismiss | left |

Every other pair is refused and changes nothing.

- **A change records what the person saw** (`was`) in the fields it touches. This one record decides
  overlap after a 409, and also before a queued change is sent.
- **One open request per entity.** The next change uses the revision of the previous answer.
- **A refused change takes later unsent values of the same fields into its draft.** Values of other
  fields go on.
- **A delete replaces the person's own earlier drafts and unsent edits.** If anything it would
  delete changed unseen, it asks first.
- **There is no retry loop.** After one repeat, the change waits for a signal: the network, the
  tab, a read that worked, `Retry-After`, or the person.
- **Automatic repeats rest longer each time** (`retryDelay`): 2 to 4 s after the first, doubling
  up to 5 min, with a random part. A read or a tab that is shown does not shorten the pause. A
  saved change, the person and a confirmed session start it anew; so does a network that was lost
  and is back, after up to 2 s and at most once in 30 s. Only the person sends before `Retry-After`.
- **A clock that is set makes no pause longer.** The queue compares it with the time that ran and moves
  the pauses along. After a restart that time is unknown, so a clock that shows less than when the
  pause was set starts the same pause again. A clock set ahead may end a pause early.

Alternatives not taken:

- *Optimistic values in the query cache* (`onMutate` and rollback). The offline snapshot stores that
  cache, so an unconfirmed value would be saved as confirmed, and a rollback to a snapshot also
  removes later changes.
- *States named after Musubi's delivery statuses.* The move to the sync core would then be a rewrite.
  The machine knows only an id, a key and a base revision.

## The API

`event_scope_operations` already replays by operation id. The other event writes get the same:
the key is looked up before the revision, and its receipt is written in the write's transaction.

## The web

`useWorkspaceQueries` puts unconfirmed changes over the documents on read. `useEventMutations` keeps
its place as the only way to write.

## Verification

- `packages/optimistic/src/machine.test.ts`: every arrow, and a table in which all other pairs are refused.
- `packages/optimistic/src/convergence.test.ts`: 20,000 generated orders. At rest the view equals the
  server; every last typed value is saved or kept as a draft; no saved value flashes back; no value
  the person never saw is overwritten.
- PostgreSQL tests for the replay.
- `apps/web/production-e2e/write-latency.spec.ts`: input to first frame, before and after, on a
  production build with 200 ms of latency.
