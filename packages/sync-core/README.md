# @musubi/sync-core

Translates events and tasks between the canonical form of
[musubi-sync](https://github.com/f-tuma/musubi-sync) (a JSCalendar profile, "the core" below) and
Musubi. Pure functions without I/O. Nothing in the app calls them yet.

| Function | Gives |
| --- | --- |
| `eventFromCore(doc, master?)` | the event, its occurrences with content of their own, and `unmapped` |
| `taskFromCore(doc)` | the task and `unmapped` |
| `eventPatch(doc, edit, occurrence?)` | a core patch for an edited event or one date of it, and `unmapped` |
| `cancelOccurrencePatch(doc, occurrence)` | a core patch that cancels one date |
| `taskPatch(doc, edit)` | a core patch for an edited task, and `unmapped` |

`unmapped` names what the other side cannot hold, with the reason. A caller must not ignore it: on
a read it is something the person does not see, on an edit something that was not saved. `created`,
`updated` and an event's `sequence` are bookkeeping and are never reported.

A patch holds only what differs from the document. Pass `master` for an occurrence that Google keeps
as an item of its own; a cancelled one has no title or length without it.

## Tests and fixtures

`pnpm --filter @musubi/sync-core test`

- `parity.test.ts` reads each raw object with today's adapters and through the canonical form, and
  compares title, times, zone, all-day flag, rules, exceptions, place, notes, organizer, attendees
  and status. It also compares the dates `@musubi/calendar` draws. It fails on a difference that is
  not in the list below, and on a listed one that is gone.
- `patch.test.ts` checks that saving an unchanged item writes nothing and that each edit writes only
  itself.

`fixtures/` is copied unchanged from musubi-sync at
`fe3ecce459f9aa3e2bf3fb8df264f676409658b2`: `crates/musubi-google/tests/{fixtures,snapshots}` and
`crates/musubi-ical/tests/{fixtures,snapshots}`, events and tasks only. All of it is synthetic. To
update, copy both directories from one newer commit and change the hash here. This commit is older
than `virtualLocations` and `links`: `patch.test.ts` covers them on made-up documents, and the
link of the Google task `subtask` is a listed difference until the next copy.

## Differences

**Ours wrong**: the core reads it better than today's adapters. **Core wrong**: the core loses or
refuses something it should not. **Accepted**: both are right, or the limit is known and reported.

### Reading, today's adapters against the core

| # | Case (fixture) | Today | Through the core | Verdict |
| --- | --- | --- | --- | --- |
| 1 | Google event that ends in another zone than it starts (`foreign_zone`) | Refused | Right times, in the zone of the start. The zone of the end is not in the canonical form, so it cannot be reported | Ours wrong; the lost end zone is accepted |
| 2 | Google series with times and an `EXDATE;VALUE=DATE` (`series_master`) | The line is kept, and expanding the series fails | The occurrence of that day is excluded | Ours wrong |
| 3 | Invitation to some dates of a series, without the series (`exceptions_only`) | Refused | Each date is an occurrence | Ours wrong |
| 4 | Cancelled occurrence in iCalendar (`rdate_moved`) | An occurrence marked as cancelled | An excluded date. The calendar draws the same | Accepted |
| 5 | `RDATE;VALUE=PERIOD` (`rdate_period`) | The line is kept, and expanding the series fails | Dates of another length are occurrences with their own time | Ours wrong |
| 6 | Zone with a Windows, prefixed or custom name that means an IANA zone (`series`, `zone_path_prefix`, `zone_x_lic`) | Refused | The IANA zone. The test compares the rest by giving today's adapter that name | Ours wrong |
| 7 | Zone that only the file defines (`zone_custom`, `zone_fixed_offset`, `zone_unconvertible`) | Refused | Title and content without a time; `timeZone`, and `recurrenceRules` of a series, are reported | Accepted: Musubi stores IANA zones only, and another zone would be a guess |
| 8 | Repeating task with one completed occurrence (`recurring`) | That date is excluded and added again; that it is completed is dropped silently | The rule alone; the completion of that date is reported | Accepted: Musubi has no occurrence of a task |
| 9 | Change of "this and all following" (`RANGE=THISANDFUTURE`, `this_and_future`) | Refused | No canonical form, so there is nothing to read | Core wrong: the item has no view |
| 10 | Private Google event without a title, read with a reader's rights (no fixture) | "Busy" | "(untitled)", like any item without a title | Accepted: the title depends on the rights to the calendar, which the document does not hold. The caller has to choose it |
| 11 | Participant with an `EMAIL` parameter beside an address that is no `mailto:` (no fixture) | The e-mail | The address itself, such as `urn:uuid:...`. The parameter is not in the canonical form | Core wrong: the e-mail is lost, and cannot be reported |
| 12 | `URL` and `CONFERENCE` of an iCalendar event (no fixture) | No link | The link, once the core gives `links` and `virtualLocations` | Ours wrong |

### Canonical members Musubi cannot show (reported)

- Second and further locations, links or organizers, and roles Musubi does not know.
- More than one rule, and `EXRULE`: kept in the text, but Musubi does not expand them.
- A series with times whose length is in days: Musubi repeats a length in hours.
- That an answer is expected of a participant (`expectReply`).
- An all-day event with a zone or a part of a day.
- Tasks: `alerts`, `keywords`, the zone (Musubi shows the instant), a floating time (read as UTC),
  unknown statuses, content of a single occurrence.
- Any other member, by name.

### Data the canonical form leaves out

It stays in the raw object of the core, so these functions cannot see or report it: colour,
categories and attachments of an event; position of a Google task; Google
reminders other than popup and email. Google's `confidential` and `private` are both `private`.
Verdict: accepted. Musubi does not show any of it from a provider.

### Writing

| Edit | Result | Verdict |
| --- | --- | --- |
| Colour of an event | Reported; the core has no member for it | Accepted: Musubi draws the colour of the calendar, and today's adapters do not write it either |
| Link of an event | Reported; the core only reads it | Accepted: today's Google adapter does not send it either |
| Link of a task | Written | Same as today in a DAV list; Google refuses it |
| One date of a series to another zone, or to all day | `time` is reported. The core refuses it in iCalendar | Accepted |
| First date of an invitation to several dates: its zone, all-day form, or cancelling it | Reported. The document is named after that date, and the core refuses the change | Core wrong: the other dates can be changed this way, the first one cannot |
| One date, or the repetition, of a task in a zone Musubi does not know | Reported, nothing is written. Musubi shows no dates of it, so an empty date sent back is not an edit; two new dates replace the old ones | Accepted: a kept date and a new one cannot be in two zones |
| Dates and the time of a series in one edit | The time is written, `recurrence` is reported. The core moves the dates with the time | Accepted: two edits |
| `RDATE` with a period, or a date form other than that of the series | `recurrence` is reported | Accepted |
| "This and all following" | No function. The core has no operation that splits a series | Open: needs a decision |
| Provider limits, such as a Google task with a time, priority, start or another parent, or a floating Google event | Written to the patch. The core refuses the patch, or Google keeps another value | Accepted: limits belong to the provider, and the core names them |
