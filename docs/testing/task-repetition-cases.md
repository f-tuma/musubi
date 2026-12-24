# Task repetition: who decides an edit

The task's home calendar alone decides whether an edit is allowed. A second
calendar the task is linked to (a mirror) that cannot store the change never
blocks the edit: its delivery is blocked with its own reason and it receives
no partial data.

A refused home change keeps no state of its own. The edits after it wait,
because the calendar may have changed meanwhile. A discard drops the refused
change and every edit waiting with it (the dialog names their fields), reads
the home calendar and takes its version as a pull does, in one transaction
that fails as stale if the task or the calendar's accepted version moved
since. The request carries the revision the dialog was shown for, so a
discard and an edit from another device end in one order: the first to
commit wins and the other gets 409. When the calendar holds no copy of the
task the discard answers 409 "nothing to go back to": for a create the
calendar never received, the next edit becomes the create; for a task deleted
there, deleting it here ends the wait, and the answer says that the
edits waiting behind the change go with the task. A calendar that cannot be reached
answers 503 and nothing changes. A delete replaces every refused change at
the home and the edits waiting with it; it merges nothing and keeps its own
etag check, so the task is removed from the calendar.

`apps/api/src/sync/caldav_task_recurrence.integration.test.ts` reads this
table and runs one case per cell; a cell without a case, or a case without a
cell, fails it. A row is named by its first column and its second column up
to the first parenthesis. An all-day change carries `due` moved to midnight,
as the web and mobile apps send it.

| Calendar | Can store the change? | Rule change | All-day change | Plain edit | Discard |
|---|---|---|---|---|---|
| CalDAV home | yes | 200, written | 200, written as a date | 200, written | 409, nothing to discard |
| CalDAV home | no | 403, nothing saved; a new task: 403, no task | 403, nothing saved | 200; the edit waits behind a refusal accepted earlier, also when the rule is put back; the dialog names the fields the waiting edits changed, not a title a pull brought in meanwhile | 200: the calendar's version comes back, with what it changed after the refusal; after an all-day change also the flag and due it holds, so a task due at 16:00 is due at 16:00 again; the waiting edits are dropped and nothing is written; a second discard gives 409; the task gone from the calendar gives 409 |
| CalDAV mirror | yes (the task ends up not repeating) | 200: clearing the rule writes both calendars | 200, both written | 200, both written | 409, nothing to discard |
| CalDAV mirror | no (the task repeats) | 200: home written, mirror blocked and never written; adding a repetition leaves the mirror copy as it was | 200: home written, mirror blocked | 200: home written, mirror blocked | the mirror's own row: 409; the home refusal: 200 while the mirror stays blocked |
| Google home | no repetition (Google Tasks cannot repeat and keeps a date without a time) | 200, the task is kept there without the repetition, nothing to send | 200, nothing to send | 200, written | 409 when nothing was refused; a refused row made by hand (Google's writer never refuses): 200, the fields Google stores come back from it (a title changed there), the repetition, the flag and the time of day it cannot store stay |
| To Do home | no repetition (Musubi neither reads nor writes a To Do repetition; one set in To Do stays there) | 200, nothing to send; To Do keeps its own repetition | 200, written as midnight | 200, written; completing a task that repeats in To Do writes its status alone, To Do completes that item and adds the next occurrence as a new one, which the next pull imports once | 409, nothing to discard |

Linking a repeating task to a mirror is accepted (200) and the mirror is
blocked.

Completing a task of a To Do series: Microsoft Graph names the repetition of
a To Do task (`recurrence`, a `patternedRecurrence`,
https://learn.microsoft.com/en-us/graph/api/resources/todotask) and, for the
Outlook tasks To Do stores, answers a completed task of a recurring series
with "the completed task in the series, and the next task in the series"
(https://learn.microsoft.com/en-us/graph/api/outlooktask-complete?view=graph-rest-beta).
The fixture follows that: the completed item keeps its address and the next
occurrence is a new item.
