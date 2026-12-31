import assert from "node:assert/strict";
import type { EventDeliveryTarget } from "@musubi/types";
import { eventDeliveryActions, eventDeliveryDiscardDetail, eventDeliveryExplanation, eventDeliveryLabel, eventDeliveryRetryLabel } from "./event-delivery";

const receipt: EventDeliveryTarget = {
  targetId: "00000000-0000-4000-8000-000000000001",
  calendarId: "00000000-0000-4000-8000-000000000002",
  calendarName: "Outlook",
  provider: "microsoft",
  connected: true,
  owned: true,
  operationId: "00000000-0000-4000-8000-000000000003",
  action: "update",
  status: "conflict",
  revision: 2,
  latestRevision: 2,
  updatedAt: new Date(0),
  retryAt: null,
  issue: "conflict",
  graphRsvpPhase: "queued",
};

assert.equal(eventDeliveryLabel(receipt), "Outlook response not sent");
assert.match(eventDeliveryExplanation(receipt), /stopped before sending because the current Outlook state could not be confirmed/);
assert.match(eventDeliveryExplanation(receipt), /respond there/);
assert.deepEqual(eventDeliveryActions(receipt), { retry: false, review: false, discard: false });
for (const status of ["blocked", "cancelled", "not-written"] as const) {
  const stopped = { ...receipt, status };
  assert.equal(eventDeliveryLabel(stopped), "Outlook response not sent");
  assert.doesNotMatch(eventDeliveryExplanation(stopped), /will be asked/);
}
for (const status of ["pending", "attempting", "retry"] as const) {
  assert.equal(eventDeliveryLabel({ ...receipt, status }), "Response request saved");
  assert.match(eventDeliveryExplanation({ ...receipt, status }), /will be asked/);
}
for (const graphRsvpPhase of ["dispatched", "accepted", "absent"] as const) {
  const uncertain = { ...receipt, graphRsvpPhase };
  assert.notEqual(eventDeliveryLabel(uncertain), "Outlook response not sent");
  assert.match(eventDeliveryExplanation(uncertain), /will not be resent/);
  assert.equal(eventDeliveryActions(uncertain).retry, true);
  assert.equal(eventDeliveryRetryLabel(uncertain), "Check response");
}
console.log("Graph RSVP receipts distinguish stopped unsent requests from uncertain dispatched actions: OK");

const caldav = { ...receipt, provider: "caldav", graphRsvpPhase: undefined, caldavRsvpPhase: "check-only" as const };
assert.equal(eventDeliveryLabel(caldav), "CalDAV response needs verification");
assert.match(eventDeliveryExplanation(caldav), /without sending it again/);
assert.deepEqual(eventDeliveryActions(caldav), { retry: true, review: false, discard: false });
assert.equal(eventDeliveryRetryLabel(caldav), "Check response");
assert.deepEqual(eventDeliveryActions({ ...caldav, connected: false }), { retry: false, review: false, discard: false });
assert.equal(eventDeliveryActions({ ...caldav, status: "cancelled" }).retry, false);
assert.match(eventDeliveryExplanation({ ...caldav, caldavRsvpPhase: "observed", status: "completed" }), /Organizer delivery cannot be verified/);
assert.equal(eventDeliveryLabel({ ...caldav, caldavRsvpPhase: "queued" }), "CalDAV response not sent");
assert.equal(eventDeliveryLabel({ ...caldav, caldavRsvpPhase: "queued", status: "pending" }), "Response request saved");
assert.equal(eventDeliveryActions({ ...caldav, caldavRsvpPhase: "queued" }).review, false);
console.log("CalDAV RSVP receipts distinguish read-only checks from unsent requests: OK");

const heldMeeting: EventDeliveryTarget = { ...receipt, provider: "google", graphRsvpPhase: undefined, organizerPhase: "queued", status: "blocked" };
assert.match(eventDeliveryExplanation(heldMeeting), /^Musubi stopped before sending this meeting action\. .*Retry sends it/);
for (const withoutRetry of [{ status: "cancelled" }, { owned: false }, { connected: false }, { issue: "write-unsupported" }] as const)
  assert.match(eventDeliveryExplanation({ ...heldMeeting, ...withoutRetry }), /^Musubi stopped before sending this meeting action\. Sync and reopen/);
assert.match(eventDeliveryExplanation({ ...heldMeeting, status: "retry" }), /^Google will be asked to notify all guests/);
assert.deepEqual(eventDeliveryActions(heldMeeting), { retry: true, review: false, discard: false });
console.log("A stopped meeting change does not claim that guests will be notified: OK");

const unsent = { ...caldav, caldavRsvpPhase: undefined, status: "blocked" as const, discard: { revision: 2, effect: "revert" as const, drops: ["title" as const, "repeat" as const] } };
assert.equal(eventDeliveryActions(unsent).discard, true);
assert.equal(eventDeliveryActions({ ...unsent, discard: undefined }).discard, false, "only the server offers it");
assert.equal(eventDeliveryActions({ ...unsent, owned: false }).discard, false);
assert.equal(eventDeliveryActions({ ...unsent, connected: false }).discard, false);
assert.equal(eventDeliveryDiscardDetail(unsent), "Discard drops your title and repetition changes");
assert.equal(eventDeliveryDiscardDetail({ ...unsent, discard: { ...unsent.discard, drops: ["title", "time", "location"] } }), "Discard drops your title, time and location changes");
assert.equal(eventDeliveryDiscardDetail({ ...unsent, discard: { ...unsent.discard, drops: null } }), "Discard drops the changes waiting for this calendar");
assert.match(eventDeliveryDiscardDetail({ ...unsent, discard: { revision: 2, effect: "remove", drops: null } })!, /removes this new event/);
assert.match(eventDeliveryDiscardDetail({ ...unsent, discard: { revision: 2, effect: "restore", drops: null } })!, /brings the event back/);
assert.match(eventDeliveryDiscardDetail({ ...unsent, discard: { revision: 2, effect: "move-back", drops: null } })!, /returns the event to this calendar/);
const discarded = { ...unsent, status: "not-needed" as const, discard: undefined, discarded: true as const };
assert.equal(eventDeliveryLabel(discarded), "Change discarded");
assert.match(eventDeliveryExplanation(discarded), /was not sent/);
assert.match(eventDeliveryExplanation({ ...discarded, action: "create" }), /new event was removed/);
console.log("An unsent change is discarded only as the server offers it, and says what goes: OK");
