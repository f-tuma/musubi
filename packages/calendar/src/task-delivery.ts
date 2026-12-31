import type { TaskDeliveryTarget } from "@musubi/types";
import { discardDropsDetail } from "./discard-detail";

export const taskDeliveryLabel: Record<TaskDeliveryTarget["status"], string> = {
  pending: "Pending", attempting: "Sending", completed: "Delivered", "not-needed": "No change needed",
  conflict: "Provider conflict", "not-written": "Not delivered", unconfirmed: "Delivery unconfirmed",
  retry: "Retry pending", blocked: "Delivery blocked", cancelled: "Delivery stopped",
};
/** The actions below are the server's answer (`actions`, from the stored
 * row); a client offers exactly those. */
export function taskDeliveryCanRetry(target: TaskDeliveryTarget) { return target.actions.includes("retry"); }
/** The reason a blocked delivery shows, when the user can act on it. */
export const taskDeliveryReason: Record<NonNullable<TaskDeliveryTarget["reason"]>, string> = {
  "recurrence-unsupported": "This calendar can't store the new repetition",
  "linked-recurrence-unsupported": "A shared calendar can't repeat this task",
  "unseen-dates": "The calendar has dates this change would remove",
};
/** A repetition change refused for dates the calendar holds that it was made
 * without: the person applies it, removing exactly those dates. */
export function taskDeliveryCanApply(target: TaskDeliveryTarget) { return target.actions.includes("apply"); }
/** The dates applying the change removes, by day. */
export function taskDeliveryUnseenDetail(target: TaskDeliveryTarget) {
  return `Apply removes ${[...new Set((target.unseenDates ?? []).map(date => date.slice(0, 10)))].join(", ")} from the calendar`;
}
/** Discard: take back the home calendar's version (`discard`), or stop
 * sending the change without a request (`drop`). */
export function taskDeliveryCanDiscard(target: TaskDeliveryTarget) { return target.actions.includes("discard") || target.actions.includes("drop"); }
export function taskDeliveryCanRemove(target: TaskDeliveryTarget) { return target.actions.includes("remove"); }
export function taskDeliveryCanResend(target: TaskDeliveryTarget) { return target.actions.includes("resend"); }
const fieldName: Record<NonNullable<TaskDeliveryTarget["discardDrops"]>[number], string> = {
  title: "title", notes: "notes", status: "status", start: "start", due: "due", "all-day": "all-day", priority: "priority",
  repetition: "repetition", "related-task": "parent task", link: "link",
};
/** What a discard gives back to the calendar's version, by name when known. */
export function taskDeliveryDiscardDetail(target: TaskDeliveryTarget) {
  // A certain conflict on a removal means it was not made: the calendar holds
  // another version, or the change before it did not end as Musubi expected.
  // Either way the copy stays there. An uncertain one may have removed it.
  if (target.actions.includes("drop") && target.action === "delete" && target.status === "conflict" && target.issue === "conflict") return "Not removed, so the task stays in the calendar. Discard stops the removal";
  if (target.actions.includes("drop")) return "Discard stops sending this change. The next sync decides what the task shows";
  if (target.action === "delete") return "Discard brings the task back as the calendar has it";
  const fields = target.discardDrops;
  return fields?.length ? discardDropsDetail(fields.map(field => fieldName[field])) : "Discard drops the changes waiting for this calendar";
}
/** A CREATE that may already have put the task in the calendar, but Musubi
 * cannot confirm it there: the person removes it (deleted there when its
 * address is known; otherwise a copy that arrived comes back at the next
 * sync) or sends it again. */
export function taskDeliveryCreateDetail(target: TaskDeliveryTarget) {
  if (!taskDeliveryCanRemove(target)) return null;
  return taskDeliveryCanResend(target) ? "This task may already be in the calendar. Remove it, or send it again" : "This task may already be in the calendar. Remove it";
}
export const taskDeliveryResendWarning = "If the first copy arrived, the calendar will have this task twice.";
