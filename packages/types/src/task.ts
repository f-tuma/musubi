import { z } from "zod";
import { EventMutationError } from "./event";

export const TaskStatusSchema = z.enum([
  "needs-action",
  "in-process",
  "completed",
  "cancelled",
]);

const ESTIMATED_DURATION = /^PT(?=\d)(?:(\d+)H)?(?:(\d+)M)?$/;

/** Minutes of a task's `estimatedDuration`, or null when it has none. */
export function estimatedMinutes(value: string | null | undefined): number | null {
  const parts = value ? ESTIMATED_DURATION.exec(value) : null;
  const minutes = parts ? Number(parts[1] ?? 0) * 60 + Number(parts[2] ?? 0) : 0;
  return minutes > 0 && Number.isSafeInteger(minutes) ? minutes : null;
}

/** The `estimatedDuration` of this many whole minutes, or null for none. */
export function estimatedDurationOf(minutes: number | null): string | null {
  if (minutes === null || minutes <= 0 || !Number.isSafeInteger(minutes)) return null;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return `PT${hours ? `${hours}H` : ""}${rest ? `${rest}M` : ""}`;
}

/** Equal lengths have equal text, so `PT90M` is saved as `PT1H30M`. */
const EstimatedDurationSchema = z.string()
  .refine((value) => estimatedMinutes(value) !== null, "Use whole minutes above zero, such as PT45M.")
  .transform((value) => estimatedDurationOf(estimatedMinutes(value)));

export const TaskCapabilitiesSchema = z.object({
  edit: z.boolean(),
  delete: z.boolean(),
  link: z.boolean(),
  fork: z.boolean(),
  unlinkCalendarIDs: z.array(z.string()),
});

export const TaskSchema = z.object({
  id: z.string(),
  providerReadRetiredGeneration: z.number().int().positive().nullish().transform((value): number | null | undefined => value ?? undefined).optional(),
  creatorID: z.string(),
  calendarID: z.string(),
  originCalendarID: z.string().nullable().optional(),
  calendarIDs: z.array(z.string()).optional(),
  revision: z.number().int().positive().optional(),
  capabilities: TaskCapabilitiesSchema.optional(),
  title: z.string(),
  description: z.string().nullish(),
  status: TaskStatusSchema.default("needs-action"),
  start: z.coerce.date().nullish(),
  due: z.coerce.date().nullish(),
  isAllDay: z.boolean().default(false),
  completedAt: z.coerce.date().nullish(),
  percentComplete: z.number().int().min(0).max(100).default(0),
  priority: z.number().int().min(0).max(9).default(0),
  recurrence: z.string().nullish(),
  relatedTo: z.string().nullish(),
  /** How long the task should take, not the span from `start` to `due`: an
   * ISO 8601 duration such as `PT1H30M`. Null for none; absent from a server
   * that cannot keep it. */
  estimatedDuration: z.string().nullish(),
  sequence: z.number().int().nonnegative().default(0),
  url: z.string().nullish(),
});

export const TaskListResponseSchema = z.object({ tasks: z.array(TaskSchema) });

// A distinct URL is the compatibility boundary: it does not exist on an older
// API, and must never fall back to legacy writes after a failed request.
export const TASK_MUTATION_PATH = "/api/v1/task-mutations";
export const TASK_FORK_NOT_COMMITTED_CODE = "task-fork-not-committed" as const;
export const TaskClientUpgradeRequiredSchema = z.object({
  error: z.string(),
  code: z.literal("task-client-upgrade-required"),
  message: z.string(),
  localCommitted: z.literal(false),
  taskMutationPath: z.literal(TASK_MUTATION_PATH),
  requestId: z.string().optional(),
});

export const TaskCreateSchema = TaskSchema.omit({
  providerReadRetiredGeneration: true,
  creatorID: true,
  sequence: true,
  originCalendarID: true,
  calendarIDs: true,
  revision: true,
  capabilities: true,
}).extend({ estimatedDuration: EstimatedDurationSchema.nullish() });
export const TaskUpdateSchema = TaskCreateSchema.omit({ id: true }).extend({
  expectedRevision: z.number().int().positive().optional(),
  expectedProviderReadRetiredGeneration: z.number().int().nonnegative().optional(),
});

export const TaskReplaceRequestSchema = TaskUpdateSchema.extend({
  expectedRevision: z.number().int().positive(),
});

// Explicit patch fields must not apply creation defaults to omitted values.
export const TaskContentPatchSchema = z.object({
  title: z.string().optional(),
  description: z.string().nullable().optional(),
  status: TaskStatusSchema.optional(),
  start: z.coerce.date().nullable().optional(),
  due: z.coerce.date().nullable().optional(),
  isAllDay: z.boolean().optional(),
  completedAt: z.coerce.date().nullable().optional(),
  percentComplete: z.number().int().min(0).max(100).optional(),
  priority: z.number().int().min(0).max(9).optional(),
  recurrence: z.string().nullable().optional(),
  relatedTo: z.string().nullable().optional(),
  estimatedDuration: EstimatedDurationSchema.nullable().optional(),
  url: z.string().nullable().optional(),
}).strict();

export const TaskPatchRequestSchema = z.object({
  patch: TaskContentPatchSchema,
  expectedRevision: z.number().int().positive(),
  expectedProviderReadRetiredGeneration: z.number().int().nonnegative().optional(),
}).strict();

export const TaskLinkRequestSchema = z.object({
  calendarID: z.uuid(),
  expectedRevision: z.number().int().positive(),
  expectedProviderReadRetiredGeneration: z.number().int().nonnegative().optional(),
}).strict();
export const TaskForkRequestSchema = TaskLinkRequestSchema;
export const TaskDeleteRequestSchema = z.object({
  expectedRevision: z.number().int().positive(),
  unlinkCalendarID: z.uuid().optional(),
  expectedProviderReadRetiredGeneration: z.number().int().nonnegative().optional(),
}).strict();

/** A discard of a refused change, for the task revision its delivery state
 * was shown at. */
export const TaskDiscardRequestSchema = z.object({ expectedRevision: z.number().int().positive() }).strict();
/** A task field as the delivery status names it to the user. */
export const TaskDeliveryFieldSchema = z.enum(["title", "notes", "status", "start", "due", "all-day", "priority", "repetition", "related-task", "link"]);
/** An action that ends a stopped task delivery. */
export const TaskDeliveryActionSchema = z.enum(["retry", "apply", "discard", "drop", "remove", "resend"]);
export type TaskDeliveryActionKind = z.infer<typeof TaskDeliveryActionSchema>;
export const TaskDeliveryTargetSchema = z.object({
  operationId: z.uuid(),
  calendarId: z.string(),
  calendarName: z.string().nullable(),
  provider: z.string(),
  action: z.enum(["create", "update", "delete"]),
  status: z.enum(["pending", "attempting", "completed", "not-needed", "conflict", "not-written", "unconfirmed", "retry", "blocked", "cancelled"]),
  revision: z.number().int().positive(),
  owned: z.boolean(),
  issue: z.enum(["reconnect-required", "write-denied", "write-unsupported", "permission-unknown", "conflict", "unconfirmed", "destination-unavailable", "recovery-unavailable", "delivery-failed"]).nullable(),
  /** Why a blocked delivery was refused, when the user can act on it:
   * the home calendar cannot store the repetition (the change can be
   * discarded), a calendar the task is shared with cannot repeat it, or the
   * calendar holds dates the edit was made without (`unseenDates`). */
  reason: z.enum(["recurrence-unsupported", "linked-recurrence-unsupported", "unseen-dates"]).nullable().optional(),
  /** With reason `unseen-dates`: the dates the calendar holds that the
   * repetition edit was made without, as ISO dates or date-times. Applying the
   * edit removes them; discarding it takes them into the task. */
  unseenDates: z.array(z.string()).optional(),
  /** A refused change to a task the home calendar already holds: the fields
   * the waiting changes set apart from what the calendar confirmed, which a
   * discard gives back to the calendar's version. Null when they cannot be
   * named; absent when nothing can be discarded (the calendar never received
   * the task). */
  discardDrops: z.array(TaskDeliveryFieldSchema).nullable().optional(),
  /** What the person can do to end this delivery, decided by the server
   * from the whole stored row (`taskDeliveryWay`); empty while it ends by
   * itself or has ended. `retry`: send the same change again. `discard`:
   * take back the version the home calendar holds. `drop`: stop sending it
   * without a request to the calendar; it may already be there, and the
   * next read decides what the task shows. `remove`: remove a CREATE that
   * may have put the task in the calendar: deleted there when its address is
   * known, and taken out of Musubi (the task at its home, the link at a
   * linked calendar). `resend`: send that CREATE again as the task is now; it
   * may then be there twice. A server that predates this list sends none,
   * so nothing is offered. */
  actions: z.array(TaskDeliveryActionSchema).default([]),
  updatedAt: z.coerce.date(),
});
export const TaskDeliverySchema = z.object({
  taskId: z.string(),
  localRevision: z.number().int().positive().nullable(),
  targets: z.array(TaskDeliveryTargetSchema),
});
export const TaskDeliveryInboxSchema = z.object({
  items: z.array(z.object({ taskId: z.string(), savedTitle: z.string() })),
  nextCursor: z.string().nullable(),
});
const CommittedTaskSchema = TaskSchema.extend({ revision: z.number().int().positive() });
export const TaskMutationResponseSchema = z.object({
  task: CommittedTaskSchema.nullable(),
  localCommitted: z.literal(true),
  delivery: TaskDeliverySchema.optional(),
});
export const TaskDeleteResponseSchema = z.object({
  id: z.string(),
  revision: z.number().int().positive(),
  removed: z.boolean(),
  task: CommittedTaskSchema.nullable(),
  localCommitted: z.literal(true),
  delivery: TaskDeliverySchema.optional(),
});

/** `current` is null when the task is gone, and absent when the server does not say. */
export const TaskMutationFailureSchema = z.object({
  error: z.string(),
  code: z.string().startsWith("task-"),
  localCommitted: z.literal(false),
  current: TaskSchema.nullish(),
});

/** A refused task write, with the saved task when the server sent it along. */
export class TaskMutationError extends EventMutationError {
  readonly task: Task | null | undefined;

  constructor(
    failure: z.infer<typeof TaskMutationFailureSchema>,
    status?: number,
    retryAt?: number,
  ) {
    super(failure.error, false, undefined, failure.code, status, retryAt);
    this.name = "TaskMutationError";
    this.task = failure.current;
  }
}

export function requireTaskRevision(task: Pick<Task, "revision">): number {
  if (!Number.isSafeInteger(task.revision) || task.revision! < 1)
    throw new Error("Refresh the task before saving; its revision is unavailable.");
  return task.revision!;
}

export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export type Task = z.infer<typeof TaskSchema>;
export type TaskCreate = z.infer<typeof TaskCreateSchema>;
export type TaskUpdate = z.infer<typeof TaskUpdateSchema>;
export type TaskContentPatch = z.infer<typeof TaskContentPatchSchema>;
export type TaskPatchRequest = z.infer<typeof TaskPatchRequestSchema>;
export type TaskMutationResponse = z.infer<typeof TaskMutationResponseSchema>;
export type TaskDeleteResponse = z.infer<typeof TaskDeleteResponseSchema>;
export type TaskDelivery = z.infer<typeof TaskDeliverySchema>;
export type TaskDeliveryTarget = z.infer<typeof TaskDeliveryTargetSchema>;
export type TaskDeliveryField = z.infer<typeof TaskDeliveryFieldSchema>;
export type TaskDeliveryInbox = z.infer<typeof TaskDeliveryInboxSchema>;
