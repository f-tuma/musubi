import type { TaskDeliveryTarget } from "@musubi/types";

export const taskDeliveryLabel: Record<TaskDeliveryTarget["status"], string> = {
  pending: "Pending", attempting: "Sending", completed: "Delivered", "not-needed": "No change needed",
  conflict: "Provider conflict", "not-written": "Not delivered", unconfirmed: "Delivery unconfirmed",
  retry: "Retry pending", blocked: "Delivery blocked", cancelled: "Delivery stopped",
};
/** A change the person may send again. One the server already ends another
 * way (the create choice or a discard without a read) is one that sending
 * again cannot pass, and the server refuses to retry it. */
export function taskDeliveryCanRetry(target: TaskDeliveryTarget) {
  return target.owned && !target.createUnconfirmed && !target.discardUnconfirmed && !["write-unsupported", "permission-unknown", "destination-unavailable", "conflict", "unconfirmed", "recovery-unavailable"].includes(target.issue ?? "") && (target.status === "not-written" || target.status === "blocked");
}
/** The reason a blocked delivery shows, when the user can act on it. */
export const taskDeliveryReason: Record<NonNullable<TaskDeliveryTarget["reason"]>, string> = {
  "recurrence-unsupported": "This calendar can't store the new repetition",
  "linked-recurrence-unsupported": "A shared calendar can't repeat this task",
  "unseen-dates": "The calendar has dates this change would remove",
};
/** A repetition change refused for dates the calendar holds that it was made
 * without: the person applies it, removing exactly those dates, or discards it. */
export function taskDeliveryCanApply(target: TaskDeliveryTarget) {
  return target.owned && target.status === "blocked" && target.reason === "unseen-dates" && !!target.unseenDates?.length;
}
/** The dates applying the change removes, by day. */
export function taskDeliveryUnseenDetail(target: TaskDeliveryTarget) {
  return `Apply removes ${[...new Set((target.unseenDates ?? []).map(date => date.slice(0, 10)))].join(", ")} from the calendar`;
}
/** A change to a task the home calendar holds can be discarded when that
 * calendar refused it or holds a version the person has not seen (a
 * conflict): Musubi drops the changes waiting for that calendar and takes its
 * version back. A task it never received has no version to go back to. */
export function taskDeliveryCanDiscard(target: TaskDeliveryTarget) {
  if (target.discardUnconfirmed) return target.status === "conflict" || target.status === "blocked";
  return (target.status === "blocked" && (target.reason === "recurrence-unsupported" || target.reason === "unseen-dates") || target.status === "conflict" && target.issue === "conflict")
    && target.discardDrops !== undefined;
}
const fieldName: Record<NonNullable<TaskDeliveryTarget["discardDrops"]>[number], string> = {
  title: "title", notes: "notes", status: "status", start: "start", due: "due", "all-day": "all-day", priority: "priority",
  repetition: "repetition", "related-task": "parent task", link: "link",
};
/** What a discard gives back to the calendar's version, by name when known. */
export function taskDeliveryDiscardDetail(target: TaskDeliveryTarget) {
  if (target.discardUnconfirmed) return "This change may already be in the calendar. Discard stops sending it; the next sync decides what the task shows";
  if (target.action === "delete") return "Discard brings the task back as the calendar has it";
  const fields = target.discardDrops;
  return fields?.length ? `Discard drops your ${fields.map(field => fieldName[field]).join(", ")} changes` : "Discard drops the changes waiting for this calendar";
}
/** A CREATE that may already have put the task in the calendar, but Musubi
 * cannot confirm it there: the person removes the task from Musubi (a copy
 * that landed comes back at the next sync) or sends it again. */
export function taskDeliveryCreateDetail(target: TaskDeliveryTarget) {
  return target.createUnconfirmed ? "This task may already be in the calendar. Remove it from Musubi and the next sync brings back a copy that arrived, or send it again" : null;
}
export const taskDeliveryResendWarning = "If the first copy arrived, the calendar will have this task twice.";
