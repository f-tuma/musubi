# Old CalDAV imports: every change has an end

A task imported before Musubi read a VTODO's dates without a rule (RDATE
alone) stores `recurrence: null`, and so does its stored state of the calendar
(the baseline), while the calendar holds the dates. Migration 0091 reads every
CalDAV task calendar again, and that read heals the task once: the dates come
into the task and the baseline. A change can reach delivery before that.

Delivery treats dates the baseline never read as not known when the change
was made (`unknownDates` in `apps/api/src/sync/task_delivery.ts`): a calendar
version that differs from the baseline only in them is no conflict, and the
change is sent against that version with its etag check. A change that leaves
the repetition alone keeps the dates (an all-day switch writes them as days,
a timed switch at the due time); a delete removes the task and never asks
about the dates: they were part of the task the person saw as long as the
calendar kept the etag of the stored state, and once it changed Musubi cannot
tell those dates from ones added later, so the etag check makes the delete
conflict, as it does for any change, and a discard brings the task back as
the calendar has it. A change that sets
a repetition would remove dates the person never saw, so it is not written:
it waits as refused (`task-unseen-dates`), the delivery status names the dates
(`unseenDates`), and a read meanwhile heals the stored state. The person then
applies it (Retry, shown as Apply), which replaces exactly the dates shown and
is refused again if the calendar holds others by then, or discards it, which
takes the calendar's version with its dates into the task.

`apps/api/src/sync/caldav_task_old_import.integration.test.ts` runs every
cell below through the production prepare, commit, delivery and read path
against an owned CalDAV server and compares what it observes with this table.
A change still open at the end must be refused with a reason the user sees,
and the exit named in the cell must end it; any other open change fails the
run. Every cell then reads the calendar once more and asserts that nothing
waits, that the task's title, status, due, all-day flag, repetition and
deletion and the home's stored state and etag are what the home calendar
holds, that a linked copy holds the task without a repetition, and that no
resource has DATE-TIME dates beside a DATE due. A second change (a new title)
follows and the same holds again, with the title in every calendar.

- **Task state.** *Healed*: a read healed the task before the change. *Not
  healed*: no read between the change and its delivery. *Heal waiting*: a read
  while the change waits at the home; the heal is held back until no change is
  open there, and the next read heals.
- **Queued.** *Before the upgrade*: by the release before this change (its
  reader did not see the dates and its legacy writer ran). *Before the heal*:
  the calendar was down when the user edited, so no read healed it first.
  *After the heal*: after a read healed it.
- **Changes.** *Rule edit, delete*: a daily rule and then a delete, both
  queued before delivery. *Delete after refused rule*: the rule is delivered
  first (and refused where the calendar holds unseen dates), then the delete is
  queued. *Create refused before*: at the home, a new task with a
  repetition the calendar cannot store; at a mirror, the link of the task.
  Its exit is an edit that removes the repetition. At the home the new task
  is another task beside the old import, so the row's state does not change
  it: the cell also asserts that the old import heals on its own and that the
  new task reaches its calendar after the exit. At a mirror a link made
  before the heal is written (the task did not repeat then), and the update
  that the heal hands on is what the mirror refuses.
- **Cells.** *written*: the change reached the calendar, then what it holds
  (*dates kept*, *rule*). *healed*: the task holds the dates afterwards. *home*:
  the home calendar's end, for a change made with a mirror linked. *refused
  create/update (reason)*: that operation is blocked with the reason shown in
  the delivery status; *exit* and *home exit*: what ends it (*applied*: the
  person applied a change refused for unseen dates). A mirror only copies a task without a repetition, so once the home
  healed the task, the mirror refuses until the repetition is removed.

| Calendar | Task state, change queued | title edit | rule edit | all-day | complete | delete | rule edit, delete | delete after refused rule | create refused before |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| CalDAV home | healed, queued after the heal | written, dates kept; healed | written, rule | written, dates kept; healed | written, dates kept; healed | deleted | deleted | deleted | refused create (recurrence-unsupported); healed; exit: edit written |
| CalDAV home | not healed, queued before the upgrade | written, dates kept; healed | refused update (unseen-dates); exit: applied, written | written, dates kept; healed | written, dates kept; healed | deleted | deleted | deleted | refused create (recurrence-unsupported); healed; exit: edit written |
| CalDAV home | not healed, queued before the heal | written, dates kept; healed | refused update (unseen-dates); exit: applied, written | written, dates kept; healed | written, dates kept; healed | deleted | deleted | deleted | refused create (recurrence-unsupported); healed; exit: edit written |
| CalDAV home | heal waiting, queued before the upgrade | written, dates kept; healed | refused update (unseen-dates); exit: applied, written | written, dates kept; healed | written, dates kept; healed | deleted | deleted | deleted | refused create (recurrence-unsupported); healed; exit: edit written |
| CalDAV home | heal waiting, queued before the heal | written, dates kept; healed | refused update (unseen-dates); exit: applied, written | written, dates kept; healed | written, dates kept; healed | deleted | deleted | deleted | refused create (recurrence-unsupported); healed; exit: edit written |
| CalDAV mirror | healed, queued after the heal | refused create (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused create (linked-recurrence-unsupported); home written, rule; exit: repetition removed, written | refused create (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused create (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | deleted | deleted | refused create (linked-recurrence-unsupported); healed; exit: repetition removed, written |
| CalDAV mirror | not healed, queued before the upgrade | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused update (linked-recurrence-unsupported); home refused update (unseen-dates); home exit: applied, written; exit: repetition removed, written | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | deleted | deleted | refused update (linked-recurrence-unsupported); healed; exit: repetition removed, written |
| CalDAV mirror | not healed, queued before the heal | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused update (linked-recurrence-unsupported); home refused update (unseen-dates); home exit: applied, written; exit: repetition removed, written | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | deleted | deleted | refused update (linked-recurrence-unsupported); healed; exit: repetition removed, written |
| CalDAV mirror | heal waiting, queued before the upgrade | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused update (linked-recurrence-unsupported); home refused update (unseen-dates); home exit: applied, written; exit: repetition removed, written | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | deleted | deleted | refused update (linked-recurrence-unsupported); healed; exit: repetition removed, written |
| CalDAV mirror | heal waiting, queued before the heal | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused update (linked-recurrence-unsupported); home refused update (unseen-dates); home exit: applied, written; exit: repetition removed, written | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused update (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | deleted | deleted | refused update (linked-recurrence-unsupported); healed; exit: repetition removed, written |

A mirror whose own copy holds dates its stored state never read (written
there by someone else, with the same etag) is covered after the table: an
edit is no conflict there, keeps the dates, and is written at the home too.
