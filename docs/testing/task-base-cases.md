# Task changes: what each one is written against

A change to a task (an edit or a delete) is sent against the version of the
calendar's item the person last saw in Musubi, never against a newer one a
pull brought in but the task did not show, and never against an older one
when the shown one is newer. If the calendar holds anything else by then, the
change conflicts and nothing is written.

`taskDeliveryBase` in `packages/db/src/queries/task-outbox.ts` decides this
once, when the change is queued, from what the task showed at that moment:

- A change still waits for this calendar: the new one follows it. Delivery
  takes that change's result when it wrote, and otherwise what that change
  was written against. A version that change only read (it was made
  unnecessary, or its response was lost and the calendar no longer holds what
  it wrote) is not its result.
- Nothing waits: the item as Musubi last read or wrote it. A pull is held back
  from the task while a change waits, so when the last change ended without
  writing (made unnecessary, replaced, or dropped) and the task has taken no
  read since, the task still shows the version that change was made against,
  and that version is the base.
- A linked calendar only copies the home, and the task never shows its pulls:
  there the item as last read is the base.

The change stores that version as its own (`shownBase`); delivery reads no
earlier change for it. A repair of the calendar access between the last read
and the change does not make the stored version stale: delivery reads the
item under the new access and compares it.

`apps/api/src/sync/task_base_cases.integration.test.ts` runs every order
below for a CalDAV, a Google Tasks and a Microsoft To Do home, through the
task API and the delivery worker, against owned fixture servers. A small model
of the rule gives the end of each order, the run checks that every provider
ends the same way, and that this table is what the model gives (regenerate it
with `MUSUBI_WRITE_CASES=1`). When nothing waits at the end, it also reads the
calendar once more and checks that the task and the stored version are what
the calendar holds.

Steps: `E` an edit in Musubi and `D` a delete, both while the calendar is out
of reach; `C` a change in the calendar; `P` a pull; `A` a repair of the
calendar access; `S` delivery with the calendar in reach; `L` delivery of the
first waiting change whose write lands but whose response is lost (once per
order; the next `S` reads the calendar again to learn what happened). Every order starts
from a task imported from the calendar; one starting with `E S` was edited in
Musubi and delivered first. A pull appears only after a change in the calendar
or a repair, a repair only when nothing waits, and nothing is changed in
Musubi after a delete.

| Order | End |
| --- | --- |
| E S | edit completed |
| E E S | edit completed, edit completed |
| E E E S | edit completed, edit completed, edit completed |
| E E E E S | edit completed, edit completed, edit completed, edit completed |
| E E E D S | edit not-needed, edit not-needed, edit not-needed, delete completed |
| E E E C S | edit conflict, edit waits, edit waits |
| E E E L S | edit completed, edit completed, edit completed |
| E E D S | edit not-needed, edit not-needed, delete completed |
| E E D C S | edit not-needed, edit not-needed, delete conflict |
| E E D L S | edit not-needed, edit not-needed, delete completed |
| E E C S | edit conflict, edit waits |
| E E C E S | edit conflict, edit waits, edit waits |
| E E C D S | edit not-needed, edit not-needed, delete conflict |
| E E C C S | edit conflict, edit waits |
| E E C P S | edit conflict, edit waits |
| E E C L S | edit conflict, edit waits |
| E E S E S | edit completed, edit completed, edit completed |
| E E S D S | edit completed, edit completed, delete completed |
| E E S C S | edit completed, edit completed |
| E E S A S | edit completed, edit completed |
| E E L S | edit completed, edit completed |
| E E L E S | edit completed, edit completed, edit completed |
| E E L D S | edit completed, edit not-needed, delete completed |
| E E L C S | edit waits, edit waits |
| E D S | edit not-needed, delete completed |
| E D C S | edit not-needed, delete conflict |
| E D C C S | edit not-needed, delete conflict |
| E D C P S | edit not-needed, delete conflict |
| E D C L S | edit not-needed, delete conflict |
| E D S C S | edit not-needed, delete completed |
| E D S A S | edit not-needed, delete completed |
| E D L S | edit not-needed, delete completed |
| E D L C S | edit not-needed, delete conflict |
| E C S | edit conflict |
| E C E S | edit conflict, edit waits |
| E C E E S | edit conflict, edit waits, edit waits |
| E C E D S | edit not-needed, edit not-needed, delete conflict |
| E C E C S | edit conflict, edit waits |
| E C E P S | edit conflict, edit waits |
| E C E L S | edit conflict, edit waits |
| E C D S | edit not-needed, delete conflict |
| E C D C S | edit not-needed, delete conflict |
| E C D P S | edit not-needed, delete conflict |
| E C D L S | edit not-needed, delete conflict |
| E C C S | edit conflict |
| E C C E S | edit conflict, edit waits |
| E C C D S | edit not-needed, delete conflict |
| E C C C S | edit conflict |
| E C C P S | edit conflict |
| E C C L S | edit conflict |
| E C P S | edit conflict |
| E C P E S | edit conflict, edit waits |
| E C P D S | edit not-needed, delete conflict |
| E C P C S | edit conflict |
| E C P L S | edit conflict |
| E C S E S | edit conflict, edit waits |
| E C S D S | edit conflict, delete waits |
| E C S C S | edit conflict |
| E C S P S | edit conflict |
| E C S A S | edit conflict |
| E C L S | edit conflict |
| E C L E S | edit conflict, edit waits |
| E C L D S | edit conflict, delete waits |
| E C L C S | edit conflict |
| E C L P S | edit conflict |
| E S E S | edit completed, edit completed |
| E S E E S | edit completed, edit completed, edit completed |
| E S E D S | edit completed, edit not-needed, delete completed |
| E S E C S | edit completed, edit conflict |
| E S E L S | edit completed, edit completed |
| E S D S | edit completed, delete completed |
| E S D C S | edit completed, delete conflict |
| E S D L S | edit completed, delete completed |
| E S C S | edit completed |
| E S C E S | edit completed, edit conflict |
| E S C D S | edit completed, delete conflict |
| E S C C S | edit completed |
| E S C P S | edit completed |
| E S C A S | edit completed |
| E S A S | edit completed |
| E S A E S | edit completed, edit completed |
| E S A D S | edit completed, delete completed |
| E S A C S | edit completed |
| E S A P S | edit completed |
| E L S | edit completed |
| E L E S | edit completed, edit completed |
| E L E E S | edit completed, edit completed, edit completed |
| E L E D S | edit completed, edit not-needed, delete completed |
| E L E C S | edit waits, edit waits |
| E L D S | edit completed, delete completed |
| E L D C S | edit not-needed, delete conflict |
| E L C S | edit waits |
| E L C E S | edit waits, edit waits |
| E L C D S | edit not-needed, delete conflict |
| E L C C S | edit waits |
| E L C P S | edit waits |
| E L S E S | edit completed, edit completed |
| E L S D S | edit completed, delete completed |
| E L S C S | edit completed |
| E L S A S | edit completed |
| D S | delete completed |
| D C S | delete conflict |
| D C C S | delete conflict |
| D C C C S | delete conflict |
| D C C P S | delete conflict |
| D C C L S | delete conflict |
| D C P S | delete conflict |
| D C P C S | delete conflict |
| D C P L S | delete conflict |
| D C S C S | delete conflict |
| D C S P S | delete conflict |
| D C S A S | delete conflict |
| D C L S | delete conflict |
| D C L C S | delete conflict |
| D C L P S | delete conflict |
| D S C S | delete completed |
| D S C C S | delete completed |
| D S C P S | delete completed |
| D S C A S | delete completed |
| D S A S | delete completed |
| D S A C S | delete completed |
| D S A P S | delete completed |
| D L S | delete completed |
| D L C S | delete completed |
| D L C C S | delete completed |
| D L C P S | delete completed |
| D L S C S | delete completed |
| D L S A S | delete completed |
| C E S | edit conflict |
| C E E S | edit conflict, edit waits |
| C E E E S | edit conflict, edit waits, edit waits |
| C E E D S | edit not-needed, edit not-needed, delete conflict |
| C E E C S | edit conflict, edit waits |
| C E E P S | edit conflict, edit waits |
| C E E L S | edit conflict, edit waits |
| C E D S | edit not-needed, delete conflict |
| C E D C S | edit not-needed, delete conflict |
| C E D P S | edit not-needed, delete conflict |
| C E D L S | edit not-needed, delete conflict |
| C E C S | edit conflict |
| C E C E S | edit conflict, edit waits |
| C E C D S | edit not-needed, delete conflict |
| C E C C S | edit conflict |
| C E C P S | edit conflict |
| C E C L S | edit conflict |
| C E P S | edit conflict |
| C E P E S | edit conflict, edit waits |
| C E P D S | edit not-needed, delete conflict |
| C E P C S | edit conflict |
| C E P L S | edit conflict |
| C E S E S | edit conflict, edit waits |
| C E S D S | edit conflict, delete waits |
| C E S C S | edit conflict |
| C E S P S | edit conflict |
| C E S A S | edit conflict |
| C E L S | edit conflict |
| C E L E S | edit conflict, edit waits |
| C E L D S | edit conflict, delete waits |
| C E L C S | edit conflict |
| C E L P S | edit conflict |
| C D S | delete conflict |
| C D C S | delete conflict |
| C D C C S | delete conflict |
| C D C P S | delete conflict |
| C D C L S | delete conflict |
| C D P S | delete conflict |
| C D P C S | delete conflict |
| C D P L S | delete conflict |
| C D S C S | delete conflict |
| C D S P S | delete conflict |
| C D S A S | delete conflict |
| C D L S | delete conflict |
| C D L C S | delete conflict |
| C D L P S | delete conflict |
| C C E S | edit conflict |
| C C E E S | edit conflict, edit waits |
| C C E D S | edit not-needed, delete conflict |
| C C E C S | edit conflict |
| C C E P S | edit conflict |
| C C E L S | edit conflict |
| C C D S | delete conflict |
| C C D C S | delete conflict |
| C C D P S | delete conflict |
| C C D L S | delete conflict |
| C C C E S | edit conflict |
| C C C D S | delete conflict |
| C C P E S | edit completed |
| C C P D S | delete completed |
| C C A E S | edit conflict |
| C C A D S | delete conflict |
| C P E S | edit completed |
| C P E E S | edit completed, edit completed |
| C P E D S | edit not-needed, delete completed |
| C P E C S | edit conflict |
| C P E L S | edit completed |
| C P D S | delete completed |
| C P D C S | delete conflict |
| C P D L S | delete completed |
| C P C E S | edit conflict |
| C P C D S | delete conflict |
| C P A E S | edit completed |
| C P A D S | delete completed |
| C A E S | edit conflict |
| C A E E S | edit conflict, edit waits |
| C A E D S | edit not-needed, delete conflict |
| C A E C S | edit conflict |
| C A E P S | edit conflict |
| C A E L S | edit conflict |
| C A D S | delete conflict |
| C A D C S | delete conflict |
| C A D P S | delete conflict |
| C A D L S | delete conflict |
| C A C E S | edit conflict |
| C A C D S | delete conflict |
| C A P E S | edit completed |
| C A P D S | delete completed |
| A E S | edit completed |
| A E E S | edit completed, edit completed |
| A E E E S | edit completed, edit completed, edit completed |
| A E E D S | edit not-needed, edit not-needed, delete completed |
| A E E C S | edit conflict, edit waits |
| A E E P S | edit completed, edit completed |
| A E E L S | edit completed, edit completed |
| A E D S | edit not-needed, delete completed |
| A E D C S | edit not-needed, delete conflict |
| A E D P S | edit not-needed, delete completed |
| A E D L S | edit not-needed, delete completed |
| A E C S | edit conflict |
| A E C E S | edit conflict, edit waits |
| A E C D S | edit not-needed, delete conflict |
| A E C C S | edit conflict |
| A E C P S | edit conflict |
| A E C L S | edit conflict |
| A E P S | edit completed |
| A E P E S | edit completed, edit completed |
| A E P D S | edit not-needed, delete completed |
| A E P C S | edit conflict |
| A E P L S | edit completed |
| A E S E S | edit completed, edit completed |
| A E S D S | edit completed, delete completed |
| A E S C S | edit completed |
| A E S P S | edit completed |
| A E L S | edit completed |
| A E L E S | edit completed, edit completed |
| A E L D S | edit completed, delete completed |
| A E L C S | edit waits |
| A E L P S | edit completed |
| A D S | delete completed |
| A D C S | delete conflict |
| A D C C S | delete conflict |
| A D C P S | delete conflict |
| A D C L S | delete conflict |
| A D P S | delete completed |
| A D P C S | delete conflict |
| A D P L S | delete completed |
| A D S C S | delete completed |
| A D S P S | delete completed |
| A D L S | delete completed |
| A D L C S | delete completed |
| A D L P S | delete completed |
| A C E S | edit conflict |
| A C E E S | edit conflict, edit waits |
| A C E D S | edit not-needed, delete conflict |
| A C E C S | edit conflict |
| A C E P S | edit conflict |
| A C E L S | edit conflict |
| A C D S | delete conflict |
| A C D C S | delete conflict |
| A C D P S | delete conflict |
| A C D L S | delete conflict |
| A C C E S | edit conflict |
| A C C D S | delete conflict |
| A C P E S | edit completed |
| A C P D S | delete completed |
| A P E S | edit completed |
| A P E E S | edit completed, edit completed |
| A P E D S | edit not-needed, delete completed |
| A P E C S | edit conflict |
| A P E L S | edit completed |
| A P D S | delete completed |
| A P D C S | delete conflict |
| A P D L S | delete completed |
| A P C E S | edit conflict |
| A P C D S | delete conflict |
| E S E E E S | edit completed, edit completed, edit completed, edit completed |
| E S E E E E S | edit completed, edit completed, edit completed, edit completed, edit completed |
| E S E E E D S | edit completed, edit not-needed, edit not-needed, edit not-needed, delete completed |
| E S E E E C S | edit completed, edit conflict, edit waits, edit waits |
| E S E E E L S | edit completed, edit completed, edit completed, edit completed |
| E S E E D S | edit completed, edit not-needed, edit not-needed, delete completed |
| E S E E D C S | edit completed, edit not-needed, edit not-needed, delete conflict |
| E S E E D L S | edit completed, edit not-needed, edit not-needed, delete completed |
| E S E E C S | edit completed, edit conflict, edit waits |
| E S E E C E S | edit completed, edit conflict, edit waits, edit waits |
| E S E E C D S | edit completed, edit not-needed, edit not-needed, delete conflict |
| E S E E C C S | edit completed, edit conflict, edit waits |
| E S E E C P S | edit completed, edit conflict, edit waits |
| E S E E C L S | edit completed, edit conflict, edit waits |
| E S E E S E S | edit completed, edit completed, edit completed, edit completed |
| E S E E S D S | edit completed, edit completed, edit completed, delete completed |
| E S E E S C S | edit completed, edit completed, edit completed |
| E S E E S A S | edit completed, edit completed, edit completed |
| E S E E L S | edit completed, edit completed, edit completed |
| E S E E L E S | edit completed, edit completed, edit completed, edit completed |
| E S E E L D S | edit completed, edit completed, edit not-needed, delete completed |
| E S E E L C S | edit completed, edit waits, edit waits |
| E S E D C S | edit completed, edit not-needed, delete conflict |
| E S E D C C S | edit completed, edit not-needed, delete conflict |
| E S E D C P S | edit completed, edit not-needed, delete conflict |
| E S E D C L S | edit completed, edit not-needed, delete conflict |
| E S E D S C S | edit completed, edit not-needed, delete completed |
| E S E D S A S | edit completed, edit not-needed, delete completed |
| E S E D L S | edit completed, edit not-needed, delete completed |
| E S E D L C S | edit completed, edit not-needed, delete conflict |
| E S E C E S | edit completed, edit conflict, edit waits |
| E S E C E E S | edit completed, edit conflict, edit waits, edit waits |
| E S E C E D S | edit completed, edit not-needed, edit not-needed, delete conflict |
| E S E C E C S | edit completed, edit conflict, edit waits |
| E S E C E P S | edit completed, edit conflict, edit waits |
| E S E C E L S | edit completed, edit conflict, edit waits |
| E S E C D S | edit completed, edit not-needed, delete conflict |
| E S E C D C S | edit completed, edit not-needed, delete conflict |
| E S E C D P S | edit completed, edit not-needed, delete conflict |
| E S E C D L S | edit completed, edit not-needed, delete conflict |
| E S E C C S | edit completed, edit conflict |
| E S E C C E S | edit completed, edit conflict, edit waits |
| E S E C C D S | edit completed, edit not-needed, delete conflict |
| E S E C C C S | edit completed, edit conflict |
| E S E C C P S | edit completed, edit conflict |
| E S E C C L S | edit completed, edit conflict |
| E S E C P S | edit completed, edit conflict |
| E S E C P E S | edit completed, edit conflict, edit waits |
| E S E C P D S | edit completed, edit not-needed, delete conflict |
| E S E C P C S | edit completed, edit conflict |
| E S E C P L S | edit completed, edit conflict |
| E S E C S E S | edit completed, edit conflict, edit waits |
| E S E C S D S | edit completed, edit conflict, delete waits |
| E S E C S C S | edit completed, edit conflict |
| E S E C S P S | edit completed, edit conflict |
| E S E C S A S | edit completed, edit conflict |
| E S E C L S | edit completed, edit conflict |
| E S E C L E S | edit completed, edit conflict, edit waits |
| E S E C L D S | edit completed, edit conflict, delete waits |
| E S E C L C S | edit completed, edit conflict |
| E S E C L P S | edit completed, edit conflict |
| E S E S E S | edit completed, edit completed, edit completed |
| E S E S E E S | edit completed, edit completed, edit completed, edit completed |
| E S E S E D S | edit completed, edit completed, edit not-needed, delete completed |
| E S E S E C S | edit completed, edit completed, edit conflict |
| E S E S E L S | edit completed, edit completed, edit completed |
| E S E S D S | edit completed, edit completed, delete completed |
| E S E S D C S | edit completed, edit completed, delete conflict |
| E S E S D L S | edit completed, edit completed, delete completed |
| E S E S C S | edit completed, edit completed |
| E S E S C E S | edit completed, edit completed, edit conflict |
| E S E S C D S | edit completed, edit completed, delete conflict |
| E S E S C C S | edit completed, edit completed |
| E S E S C P S | edit completed, edit completed |
| E S E S C A S | edit completed, edit completed |
| E S E S A S | edit completed, edit completed |
| E S E S A E S | edit completed, edit completed, edit completed |
| E S E S A D S | edit completed, edit completed, delete completed |
| E S E S A C S | edit completed, edit completed |
| E S E S A P S | edit completed, edit completed |
| E S E L E S | edit completed, edit completed, edit completed |
| E S E L E E S | edit completed, edit completed, edit completed, edit completed |
| E S E L E D S | edit completed, edit completed, edit not-needed, delete completed |
| E S E L E C S | edit completed, edit waits, edit waits |
| E S E L D S | edit completed, edit completed, delete completed |
| E S E L D C S | edit completed, edit not-needed, delete conflict |
| E S E L C S | edit completed, edit waits |
| E S E L C E S | edit completed, edit waits, edit waits |
| E S E L C D S | edit completed, edit not-needed, delete conflict |
| E S E L C C S | edit completed, edit waits |
| E S E L C P S | edit completed, edit waits |
| E S E L S E S | edit completed, edit completed, edit completed |
| E S E L S D S | edit completed, edit completed, delete completed |
| E S E L S C S | edit completed, edit completed |
| E S E L S A S | edit completed, edit completed |
| E S D C C S | edit completed, delete conflict |
| E S D C C C S | edit completed, delete conflict |
| E S D C C P S | edit completed, delete conflict |
| E S D C C L S | edit completed, delete conflict |
| E S D C P S | edit completed, delete conflict |
| E S D C P C S | edit completed, delete conflict |
| E S D C P L S | edit completed, delete conflict |
| E S D C S C S | edit completed, delete conflict |
| E S D C S P S | edit completed, delete conflict |
| E S D C S A S | edit completed, delete conflict |
| E S D C L S | edit completed, delete conflict |
| E S D C L C S | edit completed, delete conflict |
| E S D C L P S | edit completed, delete conflict |
| E S D S C S | edit completed, delete completed |
| E S D S C C S | edit completed, delete completed |
| E S D S C P S | edit completed, delete completed |
| E S D S C A S | edit completed, delete completed |
| E S D S A S | edit completed, delete completed |
| E S D S A C S | edit completed, delete completed |
| E S D S A P S | edit completed, delete completed |
| E S D L C S | edit completed, delete completed |
| E S D L C C S | edit completed, delete completed |
| E S D L C P S | edit completed, delete completed |
| E S D L S C S | edit completed, delete completed |
| E S D L S A S | edit completed, delete completed |
| E S C E E S | edit completed, edit conflict, edit waits |
| E S C E E E S | edit completed, edit conflict, edit waits, edit waits |
| E S C E E D S | edit completed, edit not-needed, edit not-needed, delete conflict |
| E S C E E C S | edit completed, edit conflict, edit waits |
| E S C E E P S | edit completed, edit conflict, edit waits |
| E S C E E L S | edit completed, edit conflict, edit waits |
| E S C E D S | edit completed, edit not-needed, delete conflict |
| E S C E D C S | edit completed, edit not-needed, delete conflict |
| E S C E D P S | edit completed, edit not-needed, delete conflict |
| E S C E D L S | edit completed, edit not-needed, delete conflict |
| E S C E C S | edit completed, edit conflict |
| E S C E C E S | edit completed, edit conflict, edit waits |
| E S C E C D S | edit completed, edit not-needed, delete conflict |
| E S C E C C S | edit completed, edit conflict |
| E S C E C P S | edit completed, edit conflict |
| E S C E C L S | edit completed, edit conflict |
| E S C E P S | edit completed, edit conflict |
| E S C E P E S | edit completed, edit conflict, edit waits |
| E S C E P D S | edit completed, edit not-needed, delete conflict |
| E S C E P C S | edit completed, edit conflict |
| E S C E P L S | edit completed, edit conflict |
| E S C E S E S | edit completed, edit conflict, edit waits |
| E S C E S D S | edit completed, edit conflict, delete waits |
| E S C E S C S | edit completed, edit conflict |
| E S C E S P S | edit completed, edit conflict |
| E S C E S A S | edit completed, edit conflict |
| E S C E L S | edit completed, edit conflict |
| E S C E L E S | edit completed, edit conflict, edit waits |
| E S C E L D S | edit completed, edit conflict, delete waits |
| E S C E L C S | edit completed, edit conflict |
| E S C E L P S | edit completed, edit conflict |
| E S C D C S | edit completed, delete conflict |
| E S C D C C S | edit completed, delete conflict |
| E S C D C P S | edit completed, delete conflict |
| E S C D C L S | edit completed, delete conflict |
| E S C D P S | edit completed, delete conflict |
| E S C D P C S | edit completed, delete conflict |
| E S C D P L S | edit completed, delete conflict |
| E S C D S C S | edit completed, delete conflict |
| E S C D S P S | edit completed, delete conflict |
| E S C D S A S | edit completed, delete conflict |
| E S C D L S | edit completed, delete conflict |
| E S C D L C S | edit completed, delete conflict |
| E S C D L P S | edit completed, delete conflict |
| E S C C E S | edit completed, edit conflict |
| E S C C E E S | edit completed, edit conflict, edit waits |
| E S C C E D S | edit completed, edit not-needed, delete conflict |
| E S C C E C S | edit completed, edit conflict |
| E S C C E P S | edit completed, edit conflict |
| E S C C E L S | edit completed, edit conflict |
| E S C C D S | edit completed, delete conflict |
| E S C C D C S | edit completed, delete conflict |
| E S C C D P S | edit completed, delete conflict |
| E S C C D L S | edit completed, delete conflict |
| E S C C C E S | edit completed, edit conflict |
| E S C C C D S | edit completed, delete conflict |
| E S C C P E S | edit completed, edit completed |
| E S C C P D S | edit completed, delete completed |
| E S C C A E S | edit completed, edit conflict |
| E S C C A D S | edit completed, delete conflict |
| E S C P E S | edit completed, edit completed |
| E S C P E E S | edit completed, edit completed, edit completed |
| E S C P E D S | edit completed, edit not-needed, delete completed |
| E S C P E C S | edit completed, edit conflict |
| E S C P E L S | edit completed, edit completed |
| E S C P D S | edit completed, delete completed |
| E S C P D C S | edit completed, delete conflict |
| E S C P D L S | edit completed, delete completed |
| E S C P C E S | edit completed, edit conflict |
| E S C P C D S | edit completed, delete conflict |
| E S C P A E S | edit completed, edit completed |
| E S C P A D S | edit completed, delete completed |
| E S C A E S | edit completed, edit conflict |
| E S C A E E S | edit completed, edit conflict, edit waits |
| E S C A E D S | edit completed, edit not-needed, delete conflict |
| E S C A E C S | edit completed, edit conflict |
| E S C A E P S | edit completed, edit conflict |
| E S C A E L S | edit completed, edit conflict |
| E S C A D S | edit completed, delete conflict |
| E S C A D C S | edit completed, delete conflict |
| E S C A D P S | edit completed, delete conflict |
| E S C A D L S | edit completed, delete conflict |
| E S C A C E S | edit completed, edit conflict |
| E S C A C D S | edit completed, delete conflict |
| E S C A P E S | edit completed, edit completed |
| E S C A P D S | edit completed, delete completed |
| E S A E E S | edit completed, edit completed, edit completed |
| E S A E E E S | edit completed, edit completed, edit completed, edit completed |
| E S A E E D S | edit completed, edit not-needed, edit not-needed, delete completed |
| E S A E E C S | edit completed, edit conflict, edit waits |
| E S A E E P S | edit completed, edit completed, edit completed |
| E S A E E L S | edit completed, edit completed, edit completed |
| E S A E D S | edit completed, edit not-needed, delete completed |
| E S A E D C S | edit completed, edit not-needed, delete conflict |
| E S A E D P S | edit completed, edit not-needed, delete completed |
| E S A E D L S | edit completed, edit not-needed, delete completed |
| E S A E C S | edit completed, edit conflict |
| E S A E C E S | edit completed, edit conflict, edit waits |
| E S A E C D S | edit completed, edit not-needed, delete conflict |
| E S A E C C S | edit completed, edit conflict |
| E S A E C P S | edit completed, edit conflict |
| E S A E C L S | edit completed, edit conflict |
| E S A E P S | edit completed, edit completed |
| E S A E P E S | edit completed, edit completed, edit completed |
| E S A E P D S | edit completed, edit not-needed, delete completed |
| E S A E P C S | edit completed, edit conflict |
| E S A E P L S | edit completed, edit completed |
| E S A E S E S | edit completed, edit completed, edit completed |
| E S A E S D S | edit completed, edit completed, delete completed |
| E S A E S C S | edit completed, edit completed |
| E S A E S P S | edit completed, edit completed |
| E S A E L S | edit completed, edit completed |
| E S A E L E S | edit completed, edit completed, edit completed |
| E S A E L D S | edit completed, edit completed, delete completed |
| E S A E L C S | edit completed, edit waits |
| E S A E L P S | edit completed, edit completed |
| E S A D C S | edit completed, delete conflict |
| E S A D C C S | edit completed, delete conflict |
| E S A D C P S | edit completed, delete conflict |
| E S A D C L S | edit completed, delete conflict |
| E S A D P S | edit completed, delete completed |
| E S A D P C S | edit completed, delete conflict |
| E S A D P L S | edit completed, delete completed |
| E S A D S C S | edit completed, delete completed |
| E S A D S P S | edit completed, delete completed |
| E S A D L S | edit completed, delete completed |
| E S A D L C S | edit completed, delete completed |
| E S A D L P S | edit completed, delete completed |
| E S A C E S | edit completed, edit conflict |
| E S A C E E S | edit completed, edit conflict, edit waits |
| E S A C E D S | edit completed, edit not-needed, delete conflict |
| E S A C E C S | edit completed, edit conflict |
| E S A C E P S | edit completed, edit conflict |
| E S A C E L S | edit completed, edit conflict |
| E S A C D S | edit completed, delete conflict |
| E S A C D C S | edit completed, delete conflict |
| E S A C D P S | edit completed, delete conflict |
| E S A C D L S | edit completed, delete conflict |
| E S A C C E S | edit completed, edit conflict |
| E S A C C D S | edit completed, delete conflict |
| E S A C P E S | edit completed, edit completed |
| E S A C P D S | edit completed, delete completed |
| E S A P E S | edit completed, edit completed |
| E S A P E E S | edit completed, edit completed, edit completed |
| E S A P E D S | edit completed, edit not-needed, delete completed |
| E S A P E C S | edit completed, edit conflict |
| E S A P E L S | edit completed, edit completed |
| E S A P D S | edit completed, delete completed |
| E S A P D C S | edit completed, delete conflict |
| E S A P D L S | edit completed, delete completed |
| E S A P C E S | edit completed, edit conflict |
| E S A P C D S | edit completed, delete conflict |
