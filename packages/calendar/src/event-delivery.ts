import type { EventDeliveryTarget, EventDiscardField } from "@musubi/types";
import { discardDropsDetail } from "./discard-detail";

/** Shared language for the web and native clients; never aggregate receipts. */
export function eventDeliveryLabel(target: EventDeliveryTarget): string {
  if (target.discarded) return "Change discarded";
  if (target.organizerPhase && target.status === "cancelled" && target.provider === "microsoft" && target.action === "update") return "Meeting change not applied";
  if (target.caldavRsvpPhase === "observed") return "Response observed in CalDAV";
  if (target.caldavRsvpPhase === "check-only") return "CalDAV response needs verification";
  if (target.caldavRsvpPhase === "queued") return ["conflict", "blocked", "cancelled", "not-written"].includes(target.status) ? "CalDAV response not sent" : "Response request saved";
  if (graphRsvpStoppedBeforeDispatch(target)) return "Outlook response not sent";
  if (target.graphRsvpPhase) return ({ queued: "Response request saved", dispatched: "Outlook response outcome unknown", accepted: "Outlook accepted the response action", observed: "Response observed in Outlook", absent: "Outlook meeting copy unavailable" })[target.graphRsvpPhase];
  if (target.organizerPhase) return ({ unchanged: "Google meeting already matches", queued: "Google meeting change saved", dispatched: "Google meeting outcome unknown", accepted: "Google accepted the meeting action", observed: "Meeting action observed in Google", absent: "Google meeting copy unavailable" })[target.organizerPhase].replace(/Google/g, target.provider === "caldav" ? "CalDAV" : target.provider === "microsoft" ? "Outlook" : "Google");
  if (target.graphCreateCheck) return "Outlook creation needs verification";
  if (target.graphCreateAdopted) return "Provider version accepted in Musubi";
  if (target.alarmDiscarded) return "Saved alarm change discarded";
  const labels: Record<EventDeliveryTarget["status"], string> = {
    unknown: "No delivery receipt",
    pending: "Waiting to send",
    attempting: "Sending",
    completed:
      target.action === "delete" ? "Deletion confirmed" : "Delivery confirmed",
    "not-needed": "No write needed",
    conflict: "Remote changes need review",
    "not-written": "Not delivered",
    unconfirmed: "Delivery unconfirmed",
    retry: "Retry scheduled",
    blocked: "Delivery blocked",
    cancelled: "Delivery cancelled",
  };
  return labels[target.status];
}

export function eventDeliveryExplanation(target: EventDeliveryTarget): string {
  if (target.discarded) return target.action === "create" ? "The new event was removed. It was never sent." : "This change was not sent. The event has the calendar's version.";
  if (target.organizerPhase && target.status === "cancelled" && target.provider === "microsoft" && target.action === "update") return "The saved change was not applied in Outlook. Sync and reopen the current meeting before trying again.";
  if (target.caldavRsvpPhase === "observed") return "The current CalDAV response matches your choice. Organizer delivery cannot be verified.";
  if (target.caldavRsvpPhase === "check-only") return "Musubi can check the saved response without sending it again. An earlier attempt may have reached the server, or its dispatch history is unavailable. Organizer delivery cannot be verified.";
  if (target.caldavRsvpPhase === "queued") return ["conflict", "blocked", "cancelled", "not-written"].includes(target.status) ? "Musubi stopped before sending this saved response. Check the current meeting and account permissions." : "The response request is saved. Musubi will ask the CalDAV server to notify the organizer. Organizer delivery cannot be verified.";
  if (graphRsvpStoppedBeforeDispatch(target)) {
    if (target.status === "conflict") return "Musubi stopped before sending because the current Outlook state could not be confirmed. This saved response is stopped. Open the current meeting in Outlook to review it and respond there.";
    if (target.status === "cancelled") return "This saved response was cancelled before Musubi sent it. Open the current meeting in Outlook if you still want to respond.";
    return "Musubi could not send this saved response to Outlook. Check the account connection and permissions before retrying, or open the current meeting in Outlook to respond there.";
  }
  if (target.graphRsvpPhase) return target.graphRsvpPhase === "queued" ? "Outlook will be asked to send your response to the organizer. Organizer delivery cannot be verified." : target.graphRsvpPhase === "observed" ? "The current Outlook response matches your choice. Organizer delivery cannot be verified." : "The response action will not be resent. Musubi can check the current copy, but a missing copy or accepted action does not prove organizer delivery. Check Outlook if this remains unresolved.";
  if (target.organizerPhase === "unchanged") return "The meeting already matched this request. No new notification request was sent. Guest notification delivery remains unknown.";
  if (target.organizerPhase === "queued" && target.status === "blocked" && target.issue !== "write-unsupported" && eventDeliveryActions(target).retry)
    return "Musubi stopped before sending this meeting action. With the account connected, Retry sends it unless the meeting has changed since.";
  if (target.organizerPhase === "queued" && ["blocked", "cancelled"].includes(target.status)) return "Musubi stopped before sending this meeting action. Sync and reopen the current meeting before trying again.";
  if (target.organizerPhase === "queued") return `${target.provider === "caldav" ? "The CalDAV server" : target.provider === "microsoft" ? "Outlook" : "Google"} will be asked to notify all guests. Guest notification delivery cannot be verified.`;
  if (target.organizerPhase === "accepted") return `${target.provider === "caldav" ? "The CalDAV server" : target.provider === "microsoft" ? "Outlook" : "Google"} accepted the action with notification of all guests requested. Guest notification delivery cannot be verified. Checking the result never resends the action.`;
  if (target.organizerPhase) return "The action may have been sent with notification of all guests requested. Guest notification delivery cannot be verified. Checking the result never resends the action.";
  if (target.graphCreateCheck) return "Musubi can check the original creation in Outlook without creating another copy. Review changes separately if the provider version differs from the saved request.";
  if (target.graphCreateAdopted) return "The observed provider family was accepted locally. The original request remains in history; this choice sent no provider write.";
  if (target.alarmDiscarded) return "This saved request was stopped. The current CalDAV event is read on the next sync; a change already accepted by the server is not undone.";
  if (!target.connected)
    return "This connection is no longer available. The saved delivery record remains.";
  switch (target.issue) {
    case "reconnect-required":
      return "Reconnect the account in Connections, then retry this saved change.";
    case "write-denied":
      return "The provider denied writing. Restore write access, then retry.";
    case "write-unsupported":
      return "This operation is not supported for this destination.";
    case "permission-unknown":
      return "Write access could not be verified. Check the account's permissions.";
    case "conflict":
      return "The remote copy changed. Review both versions before applying your saved changes.";
    case "recovery-unavailable":
      return "The remote outcome cannot be safely established. Another copy will not be created blindly.";
    case "unconfirmed":
      return "The provider may have saved the change. Musubi must verify it before trying again.";
    case "delivery-failed":
      return "The saved change has not been confirmed at this destination.";
  }
  if (target.status === "unknown")
    return "Imported content does not prove that a later change was delivered.";
  if (target.status === "completed" || target.status === "not-needed")
    return "This receipt covers the recorded change at this destination only.";
  if (target.status === "cancelled")
    return "This saved operation stopped. Review the current state before replacing it.";
  return "The saved change is queued. Confirmation will appear after the provider responds.";
}

/** A queued phase proves no dispatch marker, but does not promise future work. */
function graphRsvpStoppedBeforeDispatch(target: EventDeliveryTarget): boolean {
  return target.graphRsvpPhase === "queued" && ["conflict", "blocked", "cancelled", "not-written"].includes(target.status);
}

export function eventDeliveryActions(target: EventDeliveryTarget) {
  const available = target.owned && target.connected && !!target.operationId;
  return {
    retry:
      available &&
      (["retry", "unconfirmed", "not-written", "blocked"].includes(target.status) || target.status === "conflict" && (target.caldavRsvpPhase === "check-only" || target.graphCreateCheck || (!!target.graphRsvpPhase && target.graphRsvpPhase !== "queued") || (!!target.organizerPhase && target.organizerPhase !== "queued"))),
    review:
      !target.caldavRsvpPhase && !target.graphRsvpPhase && !target.organizerPhase && available &&
      ["conflict", "blocked", "cancelled", "unconfirmed"].includes(
        target.status,
      ),
    discard: available && !!target.discard,
  };
}

const discardFieldName: Record<EventDiscardField, string> = {
  title: "title", time: "time", description: "description", location: "location", url: "link", repeat: "repetition", response: "response", reminders: "reminder",
};
/** What a discard gives back to the calendar's version, by name when known. */
export function eventDeliveryDiscardDetail({ discard }: EventDeliveryTarget): string | null {
  if (!discard) return null;
  switch (discard.effect) {
    case "remove": return "Discard removes this new event. It was never sent";
    case "restore": return "Discard brings the event back as the calendar has it";
    case "move-back": return "Discard returns the event to this calendar as the calendar has it";
    case "revert": return discard.drops?.length ? discardDropsDetail(discard.drops.map(field => discardFieldName[field])) : "Discard drops the changes waiting for this calendar";
  }
}

export function eventDeliveryRetryLabel(target: EventDeliveryTarget): string {
  return target.caldavRsvpPhase === "check-only" ? "Check response" : target.graphCreateCheck ? "Check creation" : target.graphRsvpPhase && target.graphRsvpPhase !== "queued" ? "Check response" : target.organizerPhase && target.organizerPhase !== "queued" ? "Check result" : "Retry";
}
