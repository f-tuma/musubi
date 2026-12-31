# People

What the space People is made of, without the screens. The web and the phone draw the same
state from `./react`; they never sort, search or compare contacts themselves.

People is not in the app yet. Everything shown comes from `./demo`, which is made up. No
contact is read from an account, stored or sent.

| File | What it holds |
| --- | --- |
| `contact.ts` | A contact and a group as musubi-sync sends them (`crates/musubi-model/src/contact.rs`) |
| `model.ts` | What the screens read: people, address books, groups, meetings |
| `source.ts` | What the screens ask for: `PeopleSource`, one method for each thing a person can do |
| `list.ts`, `names.ts`, `sort.ts`, `search.ts` | The list: names, letters, order, search |
| `join.ts` | The same person twice: who may be one, and what a joined card shows |
| `edit.ts` | The form, and the patch it makes for each card |
| `meetings.ts` | Seeing soon, Together, and free time to plan in |
| `words.ts` | Sentences both platforms say the same way |
| `react.ts` | `usePeopleSpace`: the state of the whole space |
| `memory.ts`, `demo.ts` | A source in memory, and made-up people |

## Rules

- A person is one card or more joined ones. A join is a record of Musubi beside the cards and
  changes none of them, so it can be undone at any time.
- Only a shared number or address makes a possible duplicate. From three holders on it takes
  the same name as well, or a company switchboard would pair everybody.
- A form sends only what changed. Whatever it does not show stays in the card.
- Meetings belong to a person by e-mail address. Without one, nothing is claimed.
- Names sort by the language of the device. `sort.ts` has its own order because
  `Intl.Collator` asks the system for every comparison on the phone.

## The calls the screens need

This is what `PeopleSource` has to be answered from. The left column is what a screen does;
the right one is what musubi-sync has (`crates/musubi-syncd/openapi.yaml`) or what is missing.

| Screen | Call | State |
| --- | --- | --- |
| List, card, search, groups | Entities of the kinds `contact` and `contact_group` for each collection, page by page, then the changes since the last one | There |
| Saved in | Collections with `kind`, name, whether they can be written to, and the state of the account | There |
| New person | Create a `contact` in one collection; in two for "Both" | There, one mutation for each |
| Edit | Update an entity with a patch of the changed members, with `base_rev` | There |
| Delete, with a way back | Delete an entity. The way back needs either a delete that waits a few seconds, or a restore | Restore is planned in phase 4 of musubi-sync |
| Card says what an account refused | The state of a mutation: `failed`, with the members that did not fit | There. `message` names them as text; the screens need them as a list |
| Try again, keep the old one | The same patch again under a new key; or nothing, once the entity is back as the provider has it | There |
| Photo | The photo through the Musubi server. The link of a provider must not be opened from the device, it tells the provider who looks at whom | Missing. An embedded photo has no bytes in the model either |

These belong to Musubi, not to a provider. They need tables of its own and nobody has them yet:

| Screen | What to store for each user |
| --- | --- |
| Join, undo | A person with the ids of its entities, and whose name and birthday is right |
| Two different people | A pair of entity ids |
| Favourites | An entity id, or the id of the person |

And from the calendar, which the app already has:

| Screen | What it needs |
| --- | --- |
| Seeing soon, Together | Events with the address and the answer of each guest. Today `providerEventState` has them for one event at a time; the screens need them for a range |
| Plan | Events of the calendars that take my time, and the range they are loaded for |
| Plan, invite | Whether a calendar sends invitations, and creating an event with a guest |

### Joining is not `Attach`

Phase 4 of musubi-sync plans `Attach { truth }`: one entity in two places, where one side is
written over the other. The design promises the opposite: both cards stay as they are and the
join can be undone. So a join has to be a record in Musubi, as above, and a change of a joined
person is one mutation for each card. This works without phase 4.
