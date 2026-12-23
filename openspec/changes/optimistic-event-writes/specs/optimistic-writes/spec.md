# Spec Delta

## Purpose

Show a person's change at once without ever presenting it as saved before it is.

## ADDED Requirements

### Requirement: OW-01 A change is shown before it is confirmed
The client SHALL show an accepted user action in the next frame and send it in the background.

#### Scenario: Renaming an event on a slow connection
- **WHEN** the person saves a new title and the server needs 200 ms
- **THEN** the new title is on the calendar in the next frame

### Requirement: OW-02 Confirmation is invisible
A saved change SHALL stay in the view until a document of its revision replaces it, in one render.

#### Scenario: An older document arrives after the answer
- **WHEN** the server saved the change as revision 3 and a read of revision 2 arrives later
- **THEN** the old value is never shown

### Requirement: OW-03 No edit is lost
Only an explicit answer SHALL take a change out of the view, and its values SHALL be kept as a draft
with the reason. A lost answer is not a refusal.

#### Scenario: The first of three changes is refused
- **WHEN** later changes touch other fields
- **THEN** they are sent, and later values of the refused field join its draft

### Requirement: OW-04 The person decides about their own field
Changes of different fields SHALL both be kept. When the same field changed on both sides, the client
SHALL show the server's value, offer the person's own, and choose neither silently.

#### Scenario: Two people rename the same event
- **WHEN** the server answers that the title has changed
- **THEN** the person sees both titles and picks one

### Requirement: OW-05 One key has one content
A key SHALL never be sent with two bodies. A rebased change gets a new key.

#### Scenario: The answer is lost
- **WHEN** the request is repeated
- **THEN** its key and body are the same as before

### Requirement: OW-06 The server answers a repeated key with the first result
A repeated `Idempotency-Key` SHALL return the first result without writing again. The same key with
another body SHALL be refused. Requests without a key SHALL behave as before.

#### Scenario: The server saved the change and its answer was lost
- **WHEN** the client repeats the request after someone else changed the event
- **THEN** the server reports the first write's result and not a conflict

### Requirement: OW-07 Unconfirmed is never stored as confirmed
Unconfirmed values SHALL NOT enter the query cache, the offline snapshot or an export.

#### Scenario: The app is closed while a change is on its way
- **WHEN** the app opens again
- **THEN** it shows the server's value

### Requirement: OW-08 Failure is told once
The client SHALL mark a change in progress only after about one second, and SHALL tell failures at
once, one notice per cause, also to a screen reader.

#### Scenario: Ten changes fail for one reason
- **WHEN** the session has ended
- **THEN** there is one notice
