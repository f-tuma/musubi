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

A change the calendar refused, and one found in conflict, stop the changes
behind them for that calendar until the person discards them, which drops
them and takes the calendar's version; a delete in Musubi replaces them
instead, against the version the first of them was made against. A change
whose response was lost is read again at the next delivery: it completes when
the calendar still holds what it wrote, ends unnecessary when a delete behind
it made it so, and otherwise is a conflict like any other, since the calendar
holds a version nobody saw and none of the change.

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

Steps: `E` an edit in Musubi, `R` an edit the calendar refuses (once per
order), and `D` a delete, all while the calendar is out of reach; `C` a change
in the calendar; `P` a pull; `A` a repair of the calendar access; `S` delivery
with the calendar in reach; `L` delivery of the first waiting change whose
write lands but whose response is lost (once per order; the next `S` reads the
calendar again to learn what happened). Every order starts from a task
imported from the calendar; one starting with `E S` was edited in Musubi and
delivered first. A pull appears only after a change in the calendar or a
repair, a repair only when nothing waits, and nothing is changed in Musubi
after a delete. An order that ends with a refused change or a conflict is then
discarded, and the task must hold what the calendar holds.

After the table, the same run covers a write that lands and is answered but
whose acknowledgement is never stored, followed by a change in the calendar
and a pull (an edit then an edit, an edit then a delete, and a delete whose
item the calendar creates again, for each home, and an edit at a linked
calendar). The next delivery reads the calendar and finds a version that holds
nothing of the write: that is a conflict, and a conflict keeps no result of a
write (`finishTaskOutboxInTransaction`), so the discard, a delete behind it
and the linked calendar's resend all go ahead.

| Order | End |
| --- | --- |
| E S | edit completed |
| E E S | edit completed, edit completed |
| E E E S | edit completed, edit completed, edit completed |
| E E E E S | edit completed, edit completed, edit completed, edit completed |
| E E E R S | edit completed, edit completed, edit completed, edit refused |
| E E E D S | edit not-needed, edit not-needed, edit not-needed, delete completed |
| E E E C S | edit conflict, edit waits, edit waits |
| E E E L S | edit completed, edit completed, edit completed |
| E E R S | edit completed, edit completed, edit refused |
| E E R E S | edit completed, edit completed, edit refused, edit waits |
| E E R D S | edit not-needed, edit not-needed, edit cancelled, delete completed |
| E E R C S | edit conflict, edit waits, edit refused |
| E E D S | edit not-needed, edit not-needed, delete completed |
| E E D C S | edit not-needed, edit not-needed, delete conflict |
| E E D L S | edit not-needed, edit not-needed, delete completed |
| E E C S | edit conflict, edit waits |
| E E C E S | edit conflict, edit waits, edit waits |
| E E C R S | edit conflict, edit waits, edit refused |
| E E C D S | edit not-needed, edit not-needed, delete conflict |
| E E C C S | edit conflict, edit waits |
| E E C P S | edit conflict, edit waits |
| E E C L S | edit conflict, edit waits |
| E E S E S | edit completed, edit completed, edit completed |
| E E S R S | edit completed, edit completed, edit refused |
| E E S D S | edit completed, edit completed, delete completed |
| E E S C S | edit completed, edit completed |
| E E S A S | edit completed, edit completed |
| E E L S | edit completed, edit completed |
| E E L E S | edit completed, edit completed, edit completed |
| E E L D S | edit completed, edit not-needed, delete completed |
| E E L C S | edit conflict, edit waits |
| E R S | edit completed, edit refused |
| E R E S | edit completed, edit refused, edit waits |
| E R E E S | edit completed, edit refused, edit waits, edit waits |
| E R E D S | edit not-needed, edit cancelled, edit cancelled, delete completed |
| E R E C S | edit conflict, edit refused, edit waits |
| E R D S | edit not-needed, edit cancelled, delete completed |
| E R D C S | edit not-needed, edit cancelled, delete conflict |
| E R C S | edit conflict, edit refused |
| E R C E S | edit conflict, edit refused, edit waits |
| E R C D S | edit not-needed, edit cancelled, delete conflict |
| E R C C S | edit conflict, edit refused |
| E R C P S | edit conflict, edit refused |
| E R S E S | edit completed, edit refused, edit waits |
| E R S D S | edit completed, edit cancelled, delete completed |
| E R S C S | edit completed, edit refused |
| E R S A S | edit completed, edit refused |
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
| E C E R S | edit conflict, edit waits, edit refused |
| E C E D S | edit not-needed, edit not-needed, delete conflict |
| E C E C S | edit conflict, edit waits |
| E C E P S | edit conflict, edit waits |
| E C E L S | edit conflict, edit waits |
| E C R S | edit conflict, edit refused |
| E C R E S | edit conflict, edit refused, edit waits |
| E C R D S | edit not-needed, edit cancelled, delete conflict |
| E C R C S | edit conflict, edit refused |
| E C R P S | edit conflict, edit refused |
| E C D S | edit not-needed, delete conflict |
| E C D C S | edit not-needed, delete conflict |
| E C D P S | edit not-needed, delete conflict |
| E C D L S | edit not-needed, delete conflict |
| E C C S | edit conflict |
| E C C E S | edit conflict, edit waits |
| E C C R S | edit conflict, edit refused |
| E C C D S | edit not-needed, delete conflict |
| E C C C S | edit conflict |
| E C C P S | edit conflict |
| E C C L S | edit conflict |
| E C P S | edit conflict |
| E C P E S | edit conflict, edit waits |
| E C P R S | edit conflict, edit refused |
| E C P D S | edit not-needed, delete conflict |
| E C P C S | edit conflict |
| E C P L S | edit conflict |
| E C S E S | edit conflict, edit waits |
| E C S R S | edit conflict, edit refused |
| E C S D S | edit cancelled, delete conflict |
| E C S C S | edit conflict |
| E C S P S | edit conflict |
| E C S A S | edit conflict |
| E C L S | edit conflict |
| E C L E S | edit conflict, edit waits |
| E C L D S | edit cancelled, delete conflict |
| E C L C S | edit conflict |
| E C L P S | edit conflict |
| E S E S | edit completed, edit completed |
| E S E E S | edit completed, edit completed, edit completed |
| E S E R S | edit completed, edit completed, edit refused |
| E S E D S | edit completed, edit not-needed, delete completed |
| E S E C S | edit completed, edit conflict |
| E S E L S | edit completed, edit completed |
| E S R S | edit completed, edit refused |
| E S R E S | edit completed, edit refused, edit waits |
| E S R D S | edit completed, edit cancelled, delete completed |
| E S R C S | edit completed, edit refused |
| E S D S | edit completed, delete completed |
| E S D C S | edit completed, delete conflict |
| E S D L S | edit completed, delete completed |
| E S C S | edit completed |
| E S C E S | edit completed, edit conflict |
| E S C R S | edit completed, edit refused |
| E S C D S | edit completed, delete conflict |
| E S C C S | edit completed |
| E S C P S | edit completed |
| E S C A S | edit completed |
| E S A S | edit completed |
| E S A E S | edit completed, edit completed |
| E S A R S | edit completed, edit refused |
| E S A D S | edit completed, delete completed |
| E S A C S | edit completed |
| E S A P S | edit completed |
| E L S | edit completed |
| E L E S | edit completed, edit completed |
| E L E E S | edit completed, edit completed, edit completed |
| E L E D S | edit completed, edit not-needed, delete completed |
| E L E C S | edit conflict, edit waits |
| E L D S | edit completed, delete completed |
| E L D C S | edit not-needed, delete conflict |
| E L C S | edit conflict |
| E L C E S | edit conflict, edit waits |
| E L C D S | edit not-needed, delete conflict |
| E L C C S | edit conflict |
| E L C P S | edit conflict |
| E L S E S | edit completed, edit completed |
| E L S D S | edit completed, delete completed |
| E L S C S | edit completed |
| E L S A S | edit completed |
| R S | edit refused |
| R E S | edit refused, edit waits |
| R E E S | edit refused, edit waits, edit waits |
| R E E E S | edit refused, edit waits, edit waits, edit waits |
| R E E D S | edit cancelled, edit cancelled, edit cancelled, delete completed |
| R E E C S | edit refused, edit waits, edit waits |
| R E D S | edit cancelled, edit cancelled, delete completed |
| R E D C S | edit cancelled, edit cancelled, delete conflict |
| R E C S | edit refused, edit waits |
| R E C E S | edit refused, edit waits, edit waits |
| R E C D S | edit cancelled, edit cancelled, delete conflict |
| R E C C S | edit refused, edit waits |
| R E C P S | edit refused, edit waits |
| R E S E S | edit refused, edit waits, edit waits |
| R E S D S | edit cancelled, edit cancelled, delete completed |
| R E S C S | edit refused, edit waits |
| R E S A S | edit refused, edit waits |
| R D S | edit cancelled, delete completed |
| R D C S | edit cancelled, delete conflict |
| R D C C S | edit cancelled, delete conflict |
| R D C P S | edit cancelled, delete conflict |
| R D S C S | edit cancelled, delete completed |
| R D S A S | edit cancelled, delete completed |
| R C S | edit refused |
| R C E S | edit refused, edit waits |
| R C E E S | edit refused, edit waits, edit waits |
| R C E D S | edit cancelled, edit cancelled, delete conflict |
| R C E C S | edit refused, edit waits |
| R C E P S | edit refused, edit waits |
| R C D S | edit cancelled, delete conflict |
| R C D C S | edit cancelled, delete conflict |
| R C D P S | edit cancelled, delete conflict |
| R C C S | edit refused |
| R C C E S | edit refused, edit waits |
| R C C D S | edit cancelled, delete conflict |
| R C C C S | edit refused |
| R C C P S | edit refused |
| R C P S | edit refused |
| R C P E S | edit refused, edit waits |
| R C P D S | edit cancelled, delete conflict |
| R C P C S | edit refused |
| R C S E S | edit refused, edit waits |
| R C S D S | edit cancelled, delete conflict |
| R C S C S | edit refused |
| R C S P S | edit refused |
| R C S A S | edit refused |
| R S E S | edit refused, edit waits |
| R S E E S | edit refused, edit waits, edit waits |
| R S E D S | edit cancelled, edit cancelled, delete completed |
| R S E C S | edit refused, edit waits |
| R S D S | edit cancelled, delete completed |
| R S D C S | edit cancelled, delete conflict |
| R S C S | edit refused |
| R S C E S | edit refused, edit waits |
| R S C D S | edit cancelled, delete conflict |
| R S C C S | edit refused |
| R S C P S | edit refused |
| R S C A S | edit refused |
| R S A S | edit refused |
| R S A E S | edit cancelled, edit completed |
| R S A D S | edit cancelled, delete completed |
| R S A C S | edit refused |
| R S A P S | edit refused |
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
| C E E R S | edit conflict, edit waits, edit refused |
| C E E D S | edit not-needed, edit not-needed, delete conflict |
| C E E C S | edit conflict, edit waits |
| C E E P S | edit conflict, edit waits |
| C E E L S | edit conflict, edit waits |
| C E R S | edit conflict, edit refused |
| C E R E S | edit conflict, edit refused, edit waits |
| C E R D S | edit not-needed, edit cancelled, delete conflict |
| C E R C S | edit conflict, edit refused |
| C E R P S | edit conflict, edit refused |
| C E D S | edit not-needed, delete conflict |
| C E D C S | edit not-needed, delete conflict |
| C E D P S | edit not-needed, delete conflict |
| C E D L S | edit not-needed, delete conflict |
| C E C S | edit conflict |
| C E C E S | edit conflict, edit waits |
| C E C R S | edit conflict, edit refused |
| C E C D S | edit not-needed, delete conflict |
| C E C C S | edit conflict |
| C E C P S | edit conflict |
| C E C L S | edit conflict |
| C E P S | edit conflict |
| C E P E S | edit conflict, edit waits |
| C E P R S | edit conflict, edit refused |
| C E P D S | edit not-needed, delete conflict |
| C E P C S | edit conflict |
| C E P L S | edit conflict |
| C E S E S | edit conflict, edit waits |
| C E S R S | edit conflict, edit refused |
| C E S D S | edit cancelled, delete conflict |
| C E S C S | edit conflict |
| C E S P S | edit conflict |
| C E S A S | edit conflict |
| C E L S | edit conflict |
| C E L E S | edit conflict, edit waits |
| C E L D S | edit cancelled, delete conflict |
| C E L C S | edit conflict |
| C E L P S | edit conflict |
| C R S | edit refused |
| C R E S | edit refused, edit waits |
| C R E E S | edit refused, edit waits, edit waits |
| C R E D S | edit cancelled, edit cancelled, delete conflict |
| C R E C S | edit refused, edit waits |
| C R E P S | edit refused, edit waits |
| C R D S | edit cancelled, delete conflict |
| C R D C S | edit cancelled, delete conflict |
| C R D P S | edit cancelled, delete conflict |
| C R C S | edit refused |
| C R C E S | edit refused, edit waits |
| C R C D S | edit cancelled, delete conflict |
| C R C C S | edit refused |
| C R C P S | edit refused |
| C R P S | edit refused |
| C R P E S | edit refused, edit waits |
| C R P D S | edit cancelled, delete conflict |
| C R P C S | edit refused |
| C R S E S | edit refused, edit waits |
| C R S D S | edit cancelled, delete conflict |
| C R S C S | edit refused |
| C R S P S | edit refused |
| C R S A S | edit refused |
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
| C C E R S | edit conflict, edit refused |
| C C E D S | edit not-needed, delete conflict |
| C C E C S | edit conflict |
| C C E P S | edit conflict |
| C C E L S | edit conflict |
| C C R S | edit refused |
| C C R E S | edit refused, edit waits |
| C C R D S | edit cancelled, delete conflict |
| C C R C S | edit refused |
| C C R P S | edit refused |
| C C D S | delete conflict |
| C C D C S | delete conflict |
| C C D P S | delete conflict |
| C C D L S | delete conflict |
| C C C E S | edit conflict |
| C C C R S | edit refused |
| C C C D S | delete conflict |
| C C P E S | edit completed |
| C C P R S | edit refused |
| C C P D S | delete completed |
| C C A E S | edit conflict |
| C C A R S | edit refused |
| C C A D S | delete conflict |
| C P E S | edit completed |
| C P E E S | edit completed, edit completed |
| C P E R S | edit completed, edit refused |
| C P E D S | edit not-needed, delete completed |
| C P E C S | edit conflict |
| C P E L S | edit completed |
| C P R S | edit refused |
| C P R E S | edit refused, edit waits |
| C P R D S | edit cancelled, delete completed |
| C P R C S | edit refused |
| C P D S | delete completed |
| C P D C S | delete conflict |
| C P D L S | delete completed |
| C P C E S | edit conflict |
| C P C R S | edit refused |
| C P C D S | delete conflict |
| C P A E S | edit completed |
| C P A R S | edit refused |
| C P A D S | delete completed |
| C A E S | edit conflict |
| C A E E S | edit conflict, edit waits |
| C A E R S | edit conflict, edit refused |
| C A E D S | edit not-needed, delete conflict |
| C A E C S | edit conflict |
| C A E P S | edit conflict |
| C A E L S | edit conflict |
| C A R S | edit refused |
| C A R E S | edit refused, edit waits |
| C A R D S | edit cancelled, delete conflict |
| C A R C S | edit refused |
| C A R P S | edit refused |
| C A D S | delete conflict |
| C A D C S | delete conflict |
| C A D P S | delete conflict |
| C A D L S | delete conflict |
| C A C E S | edit conflict |
| C A C R S | edit refused |
| C A C D S | delete conflict |
| C A P E S | edit completed |
| C A P R S | edit refused |
| C A P D S | delete completed |
| A E S | edit completed |
| A E E S | edit completed, edit completed |
| A E E E S | edit completed, edit completed, edit completed |
| A E E R S | edit completed, edit completed, edit refused |
| A E E D S | edit not-needed, edit not-needed, delete completed |
| A E E C S | edit conflict, edit waits |
| A E E P S | edit completed, edit completed |
| A E E L S | edit completed, edit completed |
| A E R S | edit completed, edit refused |
| A E R E S | edit completed, edit refused, edit waits |
| A E R D S | edit not-needed, edit cancelled, delete completed |
| A E R C S | edit conflict, edit refused |
| A E R P S | edit completed, edit refused |
| A E D S | edit not-needed, delete completed |
| A E D C S | edit not-needed, delete conflict |
| A E D P S | edit not-needed, delete completed |
| A E D L S | edit not-needed, delete completed |
| A E C S | edit conflict |
| A E C E S | edit conflict, edit waits |
| A E C R S | edit conflict, edit refused |
| A E C D S | edit not-needed, delete conflict |
| A E C C S | edit conflict |
| A E C P S | edit conflict |
| A E C L S | edit conflict |
| A E P S | edit completed |
| A E P E S | edit completed, edit completed |
| A E P R S | edit completed, edit refused |
| A E P D S | edit not-needed, delete completed |
| A E P C S | edit conflict |
| A E P L S | edit completed |
| A E S E S | edit completed, edit completed |
| A E S R S | edit completed, edit refused |
| A E S D S | edit completed, delete completed |
| A E S C S | edit completed |
| A E S P S | edit completed |
| A E L S | edit completed |
| A E L E S | edit completed, edit completed |
| A E L D S | edit completed, delete completed |
| A E L C S | edit conflict |
| A E L P S | edit completed |
| A R S | edit refused |
| A R E S | edit refused, edit waits |
| A R E E S | edit refused, edit waits, edit waits |
| A R E D S | edit cancelled, edit cancelled, delete completed |
| A R E C S | edit refused, edit waits |
| A R E P S | edit refused, edit waits |
| A R D S | edit cancelled, delete completed |
| A R D C S | edit cancelled, delete conflict |
| A R D P S | edit cancelled, delete completed |
| A R C S | edit refused |
| A R C E S | edit refused, edit waits |
| A R C D S | edit cancelled, delete conflict |
| A R C C S | edit refused |
| A R C P S | edit refused |
| A R P S | edit refused |
| A R P E S | edit refused, edit waits |
| A R P D S | edit cancelled, delete completed |
| A R P C S | edit refused |
| A R S E S | edit refused, edit waits |
| A R S D S | edit cancelled, delete completed |
| A R S C S | edit refused |
| A R S P S | edit refused |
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
| A C E R S | edit conflict, edit refused |
| A C E D S | edit not-needed, delete conflict |
| A C E C S | edit conflict |
| A C E P S | edit conflict |
| A C E L S | edit conflict |
| A C R S | edit refused |
| A C R E S | edit refused, edit waits |
| A C R D S | edit cancelled, delete conflict |
| A C R C S | edit refused |
| A C R P S | edit refused |
| A C D S | delete conflict |
| A C D C S | delete conflict |
| A C D P S | delete conflict |
| A C D L S | delete conflict |
| A C C E S | edit conflict |
| A C C R S | edit refused |
| A C C D S | delete conflict |
| A C P E S | edit completed |
| A C P R S | edit refused |
| A C P D S | delete completed |
| A P E S | edit completed |
| A P E E S | edit completed, edit completed |
| A P E R S | edit completed, edit refused |
| A P E D S | edit not-needed, delete completed |
| A P E C S | edit conflict |
| A P E L S | edit completed |
| A P R S | edit refused |
| A P R E S | edit refused, edit waits |
| A P R D S | edit cancelled, delete completed |
| A P R C S | edit refused |
| A P D S | delete completed |
| A P D C S | delete conflict |
| A P D L S | delete completed |
| A P C E S | edit conflict |
| A P C R S | edit refused |
| A P C D S | delete conflict |
| E S E E E S | edit completed, edit completed, edit completed, edit completed |
| E S E E E E S | edit completed, edit completed, edit completed, edit completed, edit completed |
| E S E E E R S | edit completed, edit completed, edit completed, edit completed, edit refused |
| E S E E E D S | edit completed, edit not-needed, edit not-needed, edit not-needed, delete completed |
| E S E E E C S | edit completed, edit conflict, edit waits, edit waits |
| E S E E E L S | edit completed, edit completed, edit completed, edit completed |
| E S E E R S | edit completed, edit completed, edit completed, edit refused |
| E S E E R E S | edit completed, edit completed, edit completed, edit refused, edit waits |
| E S E E R D S | edit completed, edit not-needed, edit not-needed, edit cancelled, delete completed |
| E S E E R C S | edit completed, edit conflict, edit waits, edit refused |
| E S E E D S | edit completed, edit not-needed, edit not-needed, delete completed |
| E S E E D C S | edit completed, edit not-needed, edit not-needed, delete conflict |
| E S E E D L S | edit completed, edit not-needed, edit not-needed, delete completed |
| E S E E C S | edit completed, edit conflict, edit waits |
| E S E E C E S | edit completed, edit conflict, edit waits, edit waits |
| E S E E C R S | edit completed, edit conflict, edit waits, edit refused |
| E S E E C D S | edit completed, edit not-needed, edit not-needed, delete conflict |
| E S E E C C S | edit completed, edit conflict, edit waits |
| E S E E C P S | edit completed, edit conflict, edit waits |
| E S E E C L S | edit completed, edit conflict, edit waits |
| E S E E S E S | edit completed, edit completed, edit completed, edit completed |
| E S E E S R S | edit completed, edit completed, edit completed, edit refused |
| E S E E S D S | edit completed, edit completed, edit completed, delete completed |
| E S E E S C S | edit completed, edit completed, edit completed |
| E S E E S A S | edit completed, edit completed, edit completed |
| E S E E L S | edit completed, edit completed, edit completed |
| E S E E L E S | edit completed, edit completed, edit completed, edit completed |
| E S E E L D S | edit completed, edit completed, edit not-needed, delete completed |
| E S E E L C S | edit completed, edit conflict, edit waits |
| E S E R E S | edit completed, edit completed, edit refused, edit waits |
| E S E R E E S | edit completed, edit completed, edit refused, edit waits, edit waits |
| E S E R E D S | edit completed, edit not-needed, edit cancelled, edit cancelled, delete completed |
| E S E R E C S | edit completed, edit conflict, edit refused, edit waits |
| E S E R D S | edit completed, edit not-needed, edit cancelled, delete completed |
| E S E R D C S | edit completed, edit not-needed, edit cancelled, delete conflict |
| E S E R C S | edit completed, edit conflict, edit refused |
| E S E R C E S | edit completed, edit conflict, edit refused, edit waits |
| E S E R C D S | edit completed, edit not-needed, edit cancelled, delete conflict |
| E S E R C C S | edit completed, edit conflict, edit refused |
| E S E R C P S | edit completed, edit conflict, edit refused |
| E S E R S E S | edit completed, edit completed, edit refused, edit waits |
| E S E R S D S | edit completed, edit completed, edit cancelled, delete completed |
| E S E R S C S | edit completed, edit completed, edit refused |
| E S E R S A S | edit completed, edit completed, edit refused |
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
| E S E C E R S | edit completed, edit conflict, edit waits, edit refused |
| E S E C E D S | edit completed, edit not-needed, edit not-needed, delete conflict |
| E S E C E C S | edit completed, edit conflict, edit waits |
| E S E C E P S | edit completed, edit conflict, edit waits |
| E S E C E L S | edit completed, edit conflict, edit waits |
| E S E C R S | edit completed, edit conflict, edit refused |
| E S E C R E S | edit completed, edit conflict, edit refused, edit waits |
| E S E C R D S | edit completed, edit not-needed, edit cancelled, delete conflict |
| E S E C R C S | edit completed, edit conflict, edit refused |
| E S E C R P S | edit completed, edit conflict, edit refused |
| E S E C D S | edit completed, edit not-needed, delete conflict |
| E S E C D C S | edit completed, edit not-needed, delete conflict |
| E S E C D P S | edit completed, edit not-needed, delete conflict |
| E S E C D L S | edit completed, edit not-needed, delete conflict |
| E S E C C S | edit completed, edit conflict |
| E S E C C E S | edit completed, edit conflict, edit waits |
| E S E C C R S | edit completed, edit conflict, edit refused |
| E S E C C D S | edit completed, edit not-needed, delete conflict |
| E S E C C C S | edit completed, edit conflict |
| E S E C C P S | edit completed, edit conflict |
| E S E C C L S | edit completed, edit conflict |
| E S E C P S | edit completed, edit conflict |
| E S E C P E S | edit completed, edit conflict, edit waits |
| E S E C P R S | edit completed, edit conflict, edit refused |
| E S E C P D S | edit completed, edit not-needed, delete conflict |
| E S E C P C S | edit completed, edit conflict |
| E S E C P L S | edit completed, edit conflict |
| E S E C S E S | edit completed, edit conflict, edit waits |
| E S E C S R S | edit completed, edit conflict, edit refused |
| E S E C S D S | edit completed, edit cancelled, delete conflict |
| E S E C S C S | edit completed, edit conflict |
| E S E C S P S | edit completed, edit conflict |
| E S E C S A S | edit completed, edit conflict |
| E S E C L S | edit completed, edit conflict |
| E S E C L E S | edit completed, edit conflict, edit waits |
| E S E C L D S | edit completed, edit cancelled, delete conflict |
| E S E C L C S | edit completed, edit conflict |
| E S E C L P S | edit completed, edit conflict |
| E S E S E S | edit completed, edit completed, edit completed |
| E S E S E E S | edit completed, edit completed, edit completed, edit completed |
| E S E S E R S | edit completed, edit completed, edit completed, edit refused |
| E S E S E D S | edit completed, edit completed, edit not-needed, delete completed |
| E S E S E C S | edit completed, edit completed, edit conflict |
| E S E S E L S | edit completed, edit completed, edit completed |
| E S E S R S | edit completed, edit completed, edit refused |
| E S E S R E S | edit completed, edit completed, edit refused, edit waits |
| E S E S R D S | edit completed, edit completed, edit cancelled, delete completed |
| E S E S R C S | edit completed, edit completed, edit refused |
| E S E S D S | edit completed, edit completed, delete completed |
| E S E S D C S | edit completed, edit completed, delete conflict |
| E S E S D L S | edit completed, edit completed, delete completed |
| E S E S C S | edit completed, edit completed |
| E S E S C E S | edit completed, edit completed, edit conflict |
| E S E S C R S | edit completed, edit completed, edit refused |
| E S E S C D S | edit completed, edit completed, delete conflict |
| E S E S C C S | edit completed, edit completed |
| E S E S C P S | edit completed, edit completed |
| E S E S C A S | edit completed, edit completed |
| E S E S A S | edit completed, edit completed |
| E S E S A E S | edit completed, edit completed, edit completed |
| E S E S A R S | edit completed, edit completed, edit refused |
| E S E S A D S | edit completed, edit completed, delete completed |
| E S E S A C S | edit completed, edit completed |
| E S E S A P S | edit completed, edit completed |
| E S E L E S | edit completed, edit completed, edit completed |
| E S E L E E S | edit completed, edit completed, edit completed, edit completed |
| E S E L E D S | edit completed, edit completed, edit not-needed, delete completed |
| E S E L E C S | edit completed, edit conflict, edit waits |
| E S E L D S | edit completed, edit completed, delete completed |
| E S E L D C S | edit completed, edit not-needed, delete conflict |
| E S E L C S | edit completed, edit conflict |
| E S E L C E S | edit completed, edit conflict, edit waits |
| E S E L C D S | edit completed, edit not-needed, delete conflict |
| E S E L C C S | edit completed, edit conflict |
| E S E L C P S | edit completed, edit conflict |
| E S E L S E S | edit completed, edit completed, edit completed |
| E S E L S D S | edit completed, edit completed, delete completed |
| E S E L S C S | edit completed, edit completed |
| E S E L S A S | edit completed, edit completed |
| E S R E E S | edit completed, edit refused, edit waits, edit waits |
| E S R E E E S | edit completed, edit refused, edit waits, edit waits, edit waits |
| E S R E E D S | edit completed, edit cancelled, edit cancelled, edit cancelled, delete completed |
| E S R E E C S | edit completed, edit refused, edit waits, edit waits |
| E S R E D S | edit completed, edit cancelled, edit cancelled, delete completed |
| E S R E D C S | edit completed, edit cancelled, edit cancelled, delete conflict |
| E S R E C S | edit completed, edit refused, edit waits |
| E S R E C E S | edit completed, edit refused, edit waits, edit waits |
| E S R E C D S | edit completed, edit cancelled, edit cancelled, delete conflict |
| E S R E C C S | edit completed, edit refused, edit waits |
| E S R E C P S | edit completed, edit refused, edit waits |
| E S R E S E S | edit completed, edit refused, edit waits, edit waits |
| E S R E S D S | edit completed, edit cancelled, edit cancelled, delete completed |
| E S R E S C S | edit completed, edit refused, edit waits |
| E S R E S A S | edit completed, edit refused, edit waits |
| E S R D C S | edit completed, edit cancelled, delete conflict |
| E S R D C C S | edit completed, edit cancelled, delete conflict |
| E S R D C P S | edit completed, edit cancelled, delete conflict |
| E S R D S C S | edit completed, edit cancelled, delete completed |
| E S R D S A S | edit completed, edit cancelled, delete completed |
| E S R C E S | edit completed, edit refused, edit waits |
| E S R C E E S | edit completed, edit refused, edit waits, edit waits |
| E S R C E D S | edit completed, edit cancelled, edit cancelled, delete conflict |
| E S R C E C S | edit completed, edit refused, edit waits |
| E S R C E P S | edit completed, edit refused, edit waits |
| E S R C D S | edit completed, edit cancelled, delete conflict |
| E S R C D C S | edit completed, edit cancelled, delete conflict |
| E S R C D P S | edit completed, edit cancelled, delete conflict |
| E S R C C S | edit completed, edit refused |
| E S R C C E S | edit completed, edit refused, edit waits |
| E S R C C D S | edit completed, edit cancelled, delete conflict |
| E S R C C C S | edit completed, edit refused |
| E S R C C P S | edit completed, edit refused |
| E S R C P S | edit completed, edit refused |
| E S R C P E S | edit completed, edit refused, edit waits |
| E S R C P D S | edit completed, edit cancelled, delete conflict |
| E S R C P C S | edit completed, edit refused |
| E S R C S E S | edit completed, edit refused, edit waits |
| E S R C S D S | edit completed, edit cancelled, delete conflict |
| E S R C S C S | edit completed, edit refused |
| E S R C S P S | edit completed, edit refused |
| E S R C S A S | edit completed, edit refused |
| E S R S E S | edit completed, edit refused, edit waits |
| E S R S E E S | edit completed, edit refused, edit waits, edit waits |
| E S R S E D S | edit completed, edit cancelled, edit cancelled, delete completed |
| E S R S E C S | edit completed, edit refused, edit waits |
| E S R S D S | edit completed, edit cancelled, delete completed |
| E S R S D C S | edit completed, edit cancelled, delete conflict |
| E S R S C S | edit completed, edit refused |
| E S R S C E S | edit completed, edit refused, edit waits |
| E S R S C D S | edit completed, edit cancelled, delete conflict |
| E S R S C C S | edit completed, edit refused |
| E S R S C P S | edit completed, edit refused |
| E S R S C A S | edit completed, edit refused |
| E S R S A S | edit completed, edit refused |
| E S R S A E S | edit completed, edit cancelled, edit completed |
| E S R S A D S | edit completed, edit cancelled, delete completed |
| E S R S A C S | edit completed, edit refused |
| E S R S A P S | edit completed, edit refused |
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
| E S C E E R S | edit completed, edit conflict, edit waits, edit refused |
| E S C E E D S | edit completed, edit not-needed, edit not-needed, delete conflict |
| E S C E E C S | edit completed, edit conflict, edit waits |
| E S C E E P S | edit completed, edit conflict, edit waits |
| E S C E E L S | edit completed, edit conflict, edit waits |
| E S C E R S | edit completed, edit conflict, edit refused |
| E S C E R E S | edit completed, edit conflict, edit refused, edit waits |
| E S C E R D S | edit completed, edit not-needed, edit cancelled, delete conflict |
| E S C E R C S | edit completed, edit conflict, edit refused |
| E S C E R P S | edit completed, edit conflict, edit refused |
| E S C E D S | edit completed, edit not-needed, delete conflict |
| E S C E D C S | edit completed, edit not-needed, delete conflict |
| E S C E D P S | edit completed, edit not-needed, delete conflict |
| E S C E D L S | edit completed, edit not-needed, delete conflict |
| E S C E C S | edit completed, edit conflict |
| E S C E C E S | edit completed, edit conflict, edit waits |
| E S C E C R S | edit completed, edit conflict, edit refused |
| E S C E C D S | edit completed, edit not-needed, delete conflict |
| E S C E C C S | edit completed, edit conflict |
| E S C E C P S | edit completed, edit conflict |
| E S C E C L S | edit completed, edit conflict |
| E S C E P S | edit completed, edit conflict |
| E S C E P E S | edit completed, edit conflict, edit waits |
| E S C E P R S | edit completed, edit conflict, edit refused |
| E S C E P D S | edit completed, edit not-needed, delete conflict |
| E S C E P C S | edit completed, edit conflict |
| E S C E P L S | edit completed, edit conflict |
| E S C E S E S | edit completed, edit conflict, edit waits |
| E S C E S R S | edit completed, edit conflict, edit refused |
| E S C E S D S | edit completed, edit cancelled, delete conflict |
| E S C E S C S | edit completed, edit conflict |
| E S C E S P S | edit completed, edit conflict |
| E S C E S A S | edit completed, edit conflict |
| E S C E L S | edit completed, edit conflict |
| E S C E L E S | edit completed, edit conflict, edit waits |
| E S C E L D S | edit completed, edit cancelled, delete conflict |
| E S C E L C S | edit completed, edit conflict |
| E S C E L P S | edit completed, edit conflict |
| E S C R E S | edit completed, edit refused, edit waits |
| E S C R E E S | edit completed, edit refused, edit waits, edit waits |
| E S C R E D S | edit completed, edit cancelled, edit cancelled, delete conflict |
| E S C R E C S | edit completed, edit refused, edit waits |
| E S C R E P S | edit completed, edit refused, edit waits |
| E S C R D S | edit completed, edit cancelled, delete conflict |
| E S C R D C S | edit completed, edit cancelled, delete conflict |
| E S C R D P S | edit completed, edit cancelled, delete conflict |
| E S C R C S | edit completed, edit refused |
| E S C R C E S | edit completed, edit refused, edit waits |
| E S C R C D S | edit completed, edit cancelled, delete conflict |
| E S C R C C S | edit completed, edit refused |
| E S C R C P S | edit completed, edit refused |
| E S C R P S | edit completed, edit refused |
| E S C R P E S | edit completed, edit refused, edit waits |
| E S C R P D S | edit completed, edit cancelled, delete conflict |
| E S C R P C S | edit completed, edit refused |
| E S C R S E S | edit completed, edit refused, edit waits |
| E S C R S D S | edit completed, edit cancelled, delete conflict |
| E S C R S C S | edit completed, edit refused |
| E S C R S P S | edit completed, edit refused |
| E S C R S A S | edit completed, edit refused |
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
| E S C C E R S | edit completed, edit conflict, edit refused |
| E S C C E D S | edit completed, edit not-needed, delete conflict |
| E S C C E C S | edit completed, edit conflict |
| E S C C E P S | edit completed, edit conflict |
| E S C C E L S | edit completed, edit conflict |
| E S C C R S | edit completed, edit refused |
| E S C C R E S | edit completed, edit refused, edit waits |
| E S C C R D S | edit completed, edit cancelled, delete conflict |
| E S C C R C S | edit completed, edit refused |
| E S C C R P S | edit completed, edit refused |
| E S C C D S | edit completed, delete conflict |
| E S C C D C S | edit completed, delete conflict |
| E S C C D P S | edit completed, delete conflict |
| E S C C D L S | edit completed, delete conflict |
| E S C C C E S | edit completed, edit conflict |
| E S C C C R S | edit completed, edit refused |
| E S C C C D S | edit completed, delete conflict |
| E S C C P E S | edit completed, edit completed |
| E S C C P R S | edit completed, edit refused |
| E S C C P D S | edit completed, delete completed |
| E S C C A E S | edit completed, edit conflict |
| E S C C A R S | edit completed, edit refused |
| E S C C A D S | edit completed, delete conflict |
| E S C P E S | edit completed, edit completed |
| E S C P E E S | edit completed, edit completed, edit completed |
| E S C P E R S | edit completed, edit completed, edit refused |
| E S C P E D S | edit completed, edit not-needed, delete completed |
| E S C P E C S | edit completed, edit conflict |
| E S C P E L S | edit completed, edit completed |
| E S C P R S | edit completed, edit refused |
| E S C P R E S | edit completed, edit refused, edit waits |
| E S C P R D S | edit completed, edit cancelled, delete completed |
| E S C P R C S | edit completed, edit refused |
| E S C P D S | edit completed, delete completed |
| E S C P D C S | edit completed, delete conflict |
| E S C P D L S | edit completed, delete completed |
| E S C P C E S | edit completed, edit conflict |
| E S C P C R S | edit completed, edit refused |
| E S C P C D S | edit completed, delete conflict |
| E S C P A E S | edit completed, edit completed |
| E S C P A R S | edit completed, edit refused |
| E S C P A D S | edit completed, delete completed |
| E S C A E S | edit completed, edit conflict |
| E S C A E E S | edit completed, edit conflict, edit waits |
| E S C A E R S | edit completed, edit conflict, edit refused |
| E S C A E D S | edit completed, edit not-needed, delete conflict |
| E S C A E C S | edit completed, edit conflict |
| E S C A E P S | edit completed, edit conflict |
| E S C A E L S | edit completed, edit conflict |
| E S C A R S | edit completed, edit refused |
| E S C A R E S | edit completed, edit refused, edit waits |
| E S C A R D S | edit completed, edit cancelled, delete conflict |
| E S C A R C S | edit completed, edit refused |
| E S C A R P S | edit completed, edit refused |
| E S C A D S | edit completed, delete conflict |
| E S C A D C S | edit completed, delete conflict |
| E S C A D P S | edit completed, delete conflict |
| E S C A D L S | edit completed, delete conflict |
| E S C A C E S | edit completed, edit conflict |
| E S C A C R S | edit completed, edit refused |
| E S C A C D S | edit completed, delete conflict |
| E S C A P E S | edit completed, edit completed |
| E S C A P R S | edit completed, edit refused |
| E S C A P D S | edit completed, delete completed |
| E S A E E S | edit completed, edit completed, edit completed |
| E S A E E E S | edit completed, edit completed, edit completed, edit completed |
| E S A E E R S | edit completed, edit completed, edit completed, edit refused |
| E S A E E D S | edit completed, edit not-needed, edit not-needed, delete completed |
| E S A E E C S | edit completed, edit conflict, edit waits |
| E S A E E P S | edit completed, edit completed, edit completed |
| E S A E E L S | edit completed, edit completed, edit completed |
| E S A E R S | edit completed, edit completed, edit refused |
| E S A E R E S | edit completed, edit completed, edit refused, edit waits |
| E S A E R D S | edit completed, edit not-needed, edit cancelled, delete completed |
| E S A E R C S | edit completed, edit conflict, edit refused |
| E S A E R P S | edit completed, edit completed, edit refused |
| E S A E D S | edit completed, edit not-needed, delete completed |
| E S A E D C S | edit completed, edit not-needed, delete conflict |
| E S A E D P S | edit completed, edit not-needed, delete completed |
| E S A E D L S | edit completed, edit not-needed, delete completed |
| E S A E C S | edit completed, edit conflict |
| E S A E C E S | edit completed, edit conflict, edit waits |
| E S A E C R S | edit completed, edit conflict, edit refused |
| E S A E C D S | edit completed, edit not-needed, delete conflict |
| E S A E C C S | edit completed, edit conflict |
| E S A E C P S | edit completed, edit conflict |
| E S A E C L S | edit completed, edit conflict |
| E S A E P S | edit completed, edit completed |
| E S A E P E S | edit completed, edit completed, edit completed |
| E S A E P R S | edit completed, edit completed, edit refused |
| E S A E P D S | edit completed, edit not-needed, delete completed |
| E S A E P C S | edit completed, edit conflict |
| E S A E P L S | edit completed, edit completed |
| E S A E S E S | edit completed, edit completed, edit completed |
| E S A E S R S | edit completed, edit completed, edit refused |
| E S A E S D S | edit completed, edit completed, delete completed |
| E S A E S C S | edit completed, edit completed |
| E S A E S P S | edit completed, edit completed |
| E S A E L S | edit completed, edit completed |
| E S A E L E S | edit completed, edit completed, edit completed |
| E S A E L D S | edit completed, edit completed, delete completed |
| E S A E L C S | edit completed, edit conflict |
| E S A E L P S | edit completed, edit completed |
| E S A R E S | edit completed, edit refused, edit waits |
| E S A R E E S | edit completed, edit refused, edit waits, edit waits |
| E S A R E D S | edit completed, edit cancelled, edit cancelled, delete completed |
| E S A R E C S | edit completed, edit refused, edit waits |
| E S A R E P S | edit completed, edit refused, edit waits |
| E S A R D S | edit completed, edit cancelled, delete completed |
| E S A R D C S | edit completed, edit cancelled, delete conflict |
| E S A R D P S | edit completed, edit cancelled, delete completed |
| E S A R C S | edit completed, edit refused |
| E S A R C E S | edit completed, edit refused, edit waits |
| E S A R C D S | edit completed, edit cancelled, delete conflict |
| E S A R C C S | edit completed, edit refused |
| E S A R C P S | edit completed, edit refused |
| E S A R P S | edit completed, edit refused |
| E S A R P E S | edit completed, edit refused, edit waits |
| E S A R P D S | edit completed, edit cancelled, delete completed |
| E S A R P C S | edit completed, edit refused |
| E S A R S E S | edit completed, edit refused, edit waits |
| E S A R S D S | edit completed, edit cancelled, delete completed |
| E S A R S C S | edit completed, edit refused |
| E S A R S P S | edit completed, edit refused |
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
| E S A C E R S | edit completed, edit conflict, edit refused |
| E S A C E D S | edit completed, edit not-needed, delete conflict |
| E S A C E C S | edit completed, edit conflict |
| E S A C E P S | edit completed, edit conflict |
| E S A C E L S | edit completed, edit conflict |
| E S A C R S | edit completed, edit refused |
| E S A C R E S | edit completed, edit refused, edit waits |
| E S A C R D S | edit completed, edit cancelled, delete conflict |
| E S A C R C S | edit completed, edit refused |
| E S A C R P S | edit completed, edit refused |
| E S A C D S | edit completed, delete conflict |
| E S A C D C S | edit completed, delete conflict |
| E S A C D P S | edit completed, delete conflict |
| E S A C D L S | edit completed, delete conflict |
| E S A C C E S | edit completed, edit conflict |
| E S A C C R S | edit completed, edit refused |
| E S A C C D S | edit completed, delete conflict |
| E S A C P E S | edit completed, edit completed |
| E S A C P R S | edit completed, edit refused |
| E S A C P D S | edit completed, delete completed |
| E S A P E S | edit completed, edit completed |
| E S A P E E S | edit completed, edit completed, edit completed |
| E S A P E R S | edit completed, edit completed, edit refused |
| E S A P E D S | edit completed, edit not-needed, delete completed |
| E S A P E C S | edit completed, edit conflict |
| E S A P E L S | edit completed, edit completed |
| E S A P R S | edit completed, edit refused |
| E S A P R E S | edit completed, edit refused, edit waits |
| E S A P R D S | edit completed, edit cancelled, delete completed |
| E S A P R C S | edit completed, edit refused |
| E S A P D S | edit completed, delete completed |
| E S A P D C S | edit completed, delete conflict |
| E S A P D L S | edit completed, delete completed |
| E S A P C E S | edit completed, edit conflict |
| E S A P C R S | edit completed, edit refused |
| E S A P C D S | edit completed, delete conflict |

## A calendar change during a write

Generated by the same run. The calendar changes its item, and a pull reads that, between a write of an edit and its read back (write), or between the read back and the acknowledgement (read back), at the home or at a linked CalDAV calendar; then the person edits, deletes or does nothing. In every row nothing the person has not seen is written over (at the home; a linked calendar only copies the home), a deleted or moved item is never written again, every end is done or has a way out, and a further edit reaches the calendars. The end lists the ways out the run took, in order.

| Calendar change | After the | At the | Then | Provider | Way out |
| --- | --- | --- | --- | --- | --- |
| title | write | home | edit | caldav | discard at the home, further edit |
| title | write | home | delete | caldav | discard at the home, further edit |
| title | write | home | nothing | caldav | discard at the home, further edit |
| title | write | linked | edit | caldav | further edit |
| title | write | linked | delete | caldav | task deleted |
| title | write | linked | nothing | caldav | pull, further edit |
| title | read back | home | edit | caldav | discard at the home, further edit |
| title | read back | home | delete | caldav | discard at the home, further edit |
| title | read back | home | nothing | caldav | discard at the home, further edit |
| title | read back | linked | edit | caldav | further edit |
| title | read back | linked | delete | caldav | task deleted |
| title | read back | linked | nothing | caldav | pull, further edit |
| field | write | home | edit | caldav | discard at the home, further edit |
| field | write | home | delete | caldav | discard at the home, further edit |
| field | write | home | nothing | caldav | discard at the home, further edit |
| field | write | linked | edit | caldav | further edit |
| field | write | linked | delete | caldav | task deleted |
| field | write | linked | nothing | caldav | pull, further edit |
| field | read back | home | edit | caldav | discard at the home, further edit |
| field | read back | home | delete | caldav | discard at the home, further edit |
| field | read back | home | nothing | caldav | discard at the home, further edit |
| field | read back | linked | edit | caldav | further edit |
| field | read back | linked | delete | caldav | task deleted |
| field | read back | linked | nothing | caldav | pull, further edit |
| deletion | write | home | edit | caldav | discard at the home, task deleted |
| deletion | write | home | delete | caldav | task deleted |
| deletion | write | home | nothing | caldav | discard at the home, task deleted |
| deletion | write | linked | edit | caldav | pull, further edit, pull |
| deletion | write | linked | delete | caldav | task deleted |
| deletion | write | linked | nothing | caldav | pull, further edit, pull |
| deletion | read back | home | edit | caldav | discard at the home, task deleted |
| deletion | read back | home | delete | caldav | task deleted |
| deletion | read back | home | nothing | caldav | further edit, discard at the home, task deleted |
| deletion | read back | linked | edit | caldav | pull, further edit, pull |
| deletion | read back | linked | delete | caldav | task deleted |
| deletion | read back | linked | nothing | caldav | further edit, pull |
| move | write | home | edit | caldav | discard at the home, task deleted |
| move | write | home | delete | caldav | task deleted |
| move | write | home | nothing | caldav | discard at the home, task deleted |
| move | write | linked | edit | caldav | pull, further edit, pull |
| move | write | linked | delete | caldav | task deleted |
| move | write | linked | nothing | caldav | pull, further edit, pull |
| move | read back | home | edit | caldav | discard at the home, task deleted |
| move | read back | home | delete | caldav | task deleted |
| move | read back | home | nothing | caldav | further edit, discard at the home, task deleted |
| move | read back | linked | edit | caldav | pull, further edit, pull |
| move | read back | linked | delete | caldav | task deleted |
| move | read back | linked | nothing | caldav | further edit, pull |
| title | write | home | edit | google | discard at the home, further edit |
| title | write | home | delete | google | discard at the home, further edit |
| title | write | home | nothing | google | discard at the home, further edit |
| title | write | linked | edit | google | further edit |
| title | write | linked | delete | google | task deleted |
| title | write | linked | nothing | google | pull, further edit |
| title | read back | home | edit | google | discard at the home, further edit |
| title | read back | home | delete | google | discard at the home, further edit |
| title | read back | home | nothing | google | discard at the home, further edit |
| title | read back | linked | edit | google | further edit |
| title | read back | linked | delete | google | task deleted |
| title | read back | linked | nothing | google | pull, further edit |
| field | write | home | edit | google | discard at the home, further edit |
| field | write | home | delete | google | discard at the home, further edit |
| field | write | home | nothing | google | discard at the home, further edit |
| field | write | linked | edit | google | further edit |
| field | write | linked | delete | google | task deleted |
| field | write | linked | nothing | google | pull, further edit |
| field | read back | home | edit | google | discard at the home, further edit |
| field | read back | home | delete | google | discard at the home, further edit |
| field | read back | home | nothing | google | discard at the home, further edit |
| field | read back | linked | edit | google | further edit |
| field | read back | linked | delete | google | task deleted |
| field | read back | linked | nothing | google | pull, further edit |
| deletion | write | home | edit | google | discard at the home, task deleted |
| deletion | write | home | delete | google | task deleted |
| deletion | write | home | nothing | google | discard at the home, task deleted |
| deletion | write | linked | edit | google | pull, further edit, pull |
| deletion | write | linked | delete | google | task deleted |
| deletion | write | linked | nothing | google | pull, further edit, pull |
| deletion | read back | home | edit | google | discard at the home, task deleted |
| deletion | read back | home | delete | google | task deleted |
| deletion | read back | home | nothing | google | further edit, discard at the home, task deleted |
| deletion | read back | linked | edit | google | pull, further edit, pull |
| deletion | read back | linked | delete | google | task deleted |
| deletion | read back | linked | nothing | google | further edit, pull |
| move | write | home | edit | google | discard at the home, task deleted |
| move | write | home | delete | google | task deleted |
| move | write | home | nothing | google | discard at the home, task deleted |
| move | write | linked | edit | google | pull, further edit, pull |
| move | write | linked | delete | google | task deleted |
| move | write | linked | nothing | google | pull, further edit, pull |
| move | read back | home | edit | google | discard at the home, task deleted |
| move | read back | home | delete | google | task deleted |
| move | read back | home | nothing | google | further edit, discard at the home, task deleted |
| move | read back | linked | edit | google | pull, further edit, pull |
| move | read back | linked | delete | google | task deleted |
| move | read back | linked | nothing | google | further edit, pull |
| title | write | home | edit | microsoft | discard at the home, further edit |
| title | write | home | delete | microsoft | discard at the home, further edit |
| title | write | home | nothing | microsoft | discard at the home, further edit |
| title | write | linked | edit | microsoft | further edit |
| title | write | linked | delete | microsoft | task deleted |
| title | write | linked | nothing | microsoft | pull, further edit |
| title | read back | home | edit | microsoft | discard at the home, further edit |
| title | read back | home | delete | microsoft | discard at the home, further edit |
| title | read back | home | nothing | microsoft | discard at the home, further edit |
| title | read back | linked | edit | microsoft | further edit |
| title | read back | linked | delete | microsoft | task deleted |
| title | read back | linked | nothing | microsoft | pull, further edit |
| field | write | home | edit | microsoft | discard at the home, further edit |
| field | write | home | delete | microsoft | discard at the home, further edit |
| field | write | home | nothing | microsoft | discard at the home, further edit |
| field | write | linked | edit | microsoft | further edit |
| field | write | linked | delete | microsoft | task deleted |
| field | write | linked | nothing | microsoft | pull, further edit |
| field | read back | home | edit | microsoft | discard at the home, further edit |
| field | read back | home | delete | microsoft | discard at the home, further edit |
| field | read back | home | nothing | microsoft | discard at the home, further edit |
| field | read back | linked | edit | microsoft | further edit |
| field | read back | linked | delete | microsoft | task deleted |
| field | read back | linked | nothing | microsoft | pull, further edit |
| deletion | write | home | edit | microsoft | discard at the home, task deleted |
| deletion | write | home | delete | microsoft | task deleted |
| deletion | write | home | nothing | microsoft | discard at the home, task deleted |
| deletion | write | linked | edit | microsoft | pull, further edit, pull |
| deletion | write | linked | delete | microsoft | task deleted |
| deletion | write | linked | nothing | microsoft | pull, further edit, pull |
| deletion | read back | home | edit | microsoft | discard at the home, task deleted |
| deletion | read back | home | delete | microsoft | task deleted |
| deletion | read back | home | nothing | microsoft | further edit, discard at the home, task deleted |
| deletion | read back | linked | edit | microsoft | pull, further edit, pull |
| deletion | read back | linked | delete | microsoft | task deleted |
| deletion | read back | linked | nothing | microsoft | further edit, pull |
| move | write | home | edit | microsoft | discard at the home, task deleted |
| move | write | home | delete | microsoft | task deleted |
| move | write | home | nothing | microsoft | discard at the home, task deleted |
| move | write | linked | edit | microsoft | pull, further edit, pull |
| move | write | linked | delete | microsoft | task deleted |
| move | write | linked | nothing | microsoft | pull, further edit, pull |
| move | read back | home | edit | microsoft | discard at the home, task deleted |
| move | read back | home | delete | microsoft | task deleted |
| move | read back | home | nothing | microsoft | further edit, discard at the home, task deleted |
| move | read back | linked | edit | microsoft | pull, further edit, pull |
| move | read back | linked | delete | microsoft | task deleted |
| move | read back | linked | nothing | microsoft | further edit, pull |
