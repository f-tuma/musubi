# Old CalDAV imports: every change has an end

A task imported before Musubi read a VTODO's dates without a rule (RDATE
alone) stores `recurrence: null`, and so does its stored state of the calendar
(the baseline), while the calendar holds the dates. Migration 0089 reads every
CalDAV task calendar again, and that read heals the task once: the dates come
into the task and the baseline. A change can reach delivery before that.

Delivery treats dates the baseline never read as not known when the change
was made (`unknownDates` in `apps/api/src/sync/task_delivery.ts`): a calendar
version that differs from the baseline only in them is no conflict, and the
change is sent against that version with its etag check. A change that leaves
the repetition alone keeps the dates; a delete removes the task; a change that
sets a rule replaces the dates, as setting a rule replaces every repetition
line, because the user chose a repetition for a task shown as not repeating.

`apps/api/src/sync/caldav_task_old_import.integration.test.ts` runs every
cell below through the production prepare, commit, delivery and read path
against an owned CalDAV server and compares what it observes with this table.
A change still open at the end must be refused with a reason the user sees,
and the exit named in the cell must end it; any other open change fails the
run.

- **Task state.** *Healed*: a read healed the task before the change. *Not
  healed*: no read between the change and its delivery. *Heal waiting*: a read
  while the change waits at the home; the heal is held back until no change is
  open there, and the next read heals.
- **Queued.** *Before the upgrade*: by the release before this change (its
  reader did not see the dates and its legacy writer ran). *Before the heal*:
  the calendar was down when the user edited, so no read healed it first.
  *After the heal*: after a read healed it.
- **Changes.** *Create refused before*: at the home, a new task with a
  repetition the calendar cannot store; at a mirror, the link of the repeating
  task. Its exit is an edit that removes the repetition.
- **Cells.** *written*: the change reached the calendar, then what it holds
  (*dates kept*, *rule*). *healed*: the task holds the dates afterwards. *home*:
  the home calendar's end, for a change made with a mirror linked. *refused
  (reason)*: blocked with the reason shown in the delivery status; *exit*: what
  ends it. A mirror only copies a task without a repetition, so once the home
  healed the task, the mirror refuses until the repetition is removed.

| Calendar | Task state, change queued | title edit | rule edit | all-day | complete | delete | create refused before |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CalDAV home | healed, queued after the heal | written, dates kept; healed | written, rule | written, dates kept; healed | written, dates kept; healed | deleted | refused (recurrence-unsupported); healed; exit: edit written |
| CalDAV home | not healed, queued before the upgrade | written, dates kept; healed | written, rule | written, dates kept; healed | written, dates kept; healed | deleted | refused (recurrence-unsupported); healed; exit: edit written |
| CalDAV home | not healed, queued before the heal | written, dates kept; healed | written, rule | written, dates kept; healed | written, dates kept; healed | deleted | refused (recurrence-unsupported); healed; exit: edit written |
| CalDAV home | heal waiting, queued before the upgrade | written, dates kept; healed | written, rule | written, dates kept; healed | written, dates kept; healed | deleted | refused (recurrence-unsupported); healed; exit: edit written |
| CalDAV home | heal waiting, queued before the heal | written, dates kept; healed | written, rule | written, dates kept; healed | written, dates kept; healed | deleted | refused (recurrence-unsupported); healed; exit: edit written |
| CalDAV mirror | healed, queued after the heal | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); home written, rule; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | refused (linked-recurrence-unsupported); healed; exit: repetition removed, written |
| CalDAV mirror | not healed, queued before the upgrade | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); home written, rule; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | refused (linked-recurrence-unsupported); healed; exit: repetition removed, written |
| CalDAV mirror | not healed, queued before the heal | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); home written, rule; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | refused (linked-recurrence-unsupported); healed; exit: repetition removed, written |
| CalDAV mirror | heal waiting, queued before the upgrade | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); home written, rule; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | refused (linked-recurrence-unsupported); healed; exit: repetition removed, written |
| CalDAV mirror | heal waiting, queued before the heal | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); home written, rule; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | refused (linked-recurrence-unsupported); healed; home written, dates kept; exit: repetition removed, written | deleted | refused (linked-recurrence-unsupported); healed; exit: repetition removed, written |

A mirror whose own copy holds dates its stored state never read (written
there by someone else, with the same etag) is covered after the table: an
edit is no conflict there, keeps the dates, and is written at the home too.
