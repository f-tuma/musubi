# Show event changes before the server confirms them

## Why

Every event write on the web waits for the server before the person sees it. The app should
react in the same frame and still never claim that something was saved when it was not.

The study behind this change is `docs/research/optimistic-writes.md` in `f-tuma/musubi-sync`
(PR 121). Its recommendations are the accepted decisions: an in-progress mark appears only after
about one second, errors appear at once, offline still refuses as today, and nothing new is
stored on the device.

## What changes

1. **`@musubi/optimistic`**: a pure state machine for unconfirmed changes, shared by web and mobile.
2. **API**: the same `Idempotency-Key` again returns the result of the first event write.
3. **Web**: editing, moving and deleting an event are shown at once and settled when the server
   confirms them.

## Outcome for the person

- A change is visible in the next frame. Nothing blinks when the server confirms it.
- A refused change goes back calmly, says why, and keeps what was typed.
- When someone else changed the same field, the person chooses. Changes of different fields are
  both kept.

## Not in this change

- Mobile (the next slice), offline queueing and storage across restarts.
- Changes that move a whole series in time, and "this and following": they still wait for the server.
- Delivery to calendar providers. It starts after the server has saved a change and is shown as today.

## Risk

- An unconfirmed value stored as confirmed. It is kept apart from the query cache, which is the
  only thing the offline snapshot writes.
- A write applied twice after a lost answer. Part 2 closes it and part 3 depends on it.
