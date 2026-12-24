import { unsaved, type Op } from "@musubi/optimistic";
import type { Event, Settings, TaskCreate } from "@musubi/types";
import { useMemo } from "react";
import type { ChangeSnapshot } from "./change-store";
import { getEventMutationError } from "./event-permissions";
import { eventFieldLabel, eventFieldText, taskFieldLabel, taskFieldText } from "./unsaved-fields";
import { useEventStore, useTaskStore } from "./use-change-store";

/** A change that the server did not take, as the person decides about it. */
export type UnsavedEntry = Readonly<{
  /** Makes it anew after someone else deleted it. */
  createAgain: () => Promise<unknown>;
  dismiss: () => void;
  errorText: (cause: unknown) => string;
  fields: readonly Readonly<{ label: string; mine: string; name: string; theirs?: string }>[];
  insist: () => void;
  key: string;
  kind: "event" | "task";
  /** An earlier attempt may have saved it, so it is not offered to be sent again. */
  maybeSaved: boolean;
  op: Op;
  retry: () => void;
  title: string;
}>;

type FieldTexts = Readonly<{
  label: (name: string) => string;
  /** Nothing when the field is empty. */
  text: (name: string, value: unknown) => string | undefined;
}>;

function fieldsOf(op: Op, { state }: ChangeSnapshot, { label, text }: FieldTexts): UnsavedEntry["fields"] {
  const theirs = op.state === "conflict" ? state.documents[op.entity]?.fields : undefined;
  return Object.entries(op.patch ?? {})
    // What was left out of something new says nothing, nor does its calendar's colour.
    .filter(([name, value]) => !op.creates || (name !== "color" && text(name, value) !== undefined))
    .map(([name, value]) => ({
      label: label(name),
      mine: text(name, value) ?? "Empty",
      name,
      ...(theirs && { theirs: text(name, theirs[name]) ?? "Empty" }),
    }));
}

type Options = Readonly<{
  onCreateEvent: (event: Event) => Promise<unknown>;
  onCreateTask: (task: TaskCreate) => Promise<unknown>;
  settings: Pick<Settings, "dateFormat" | "timeFormat">;
  userId: string;
}>;

/** What the person changed and the server does not have, events and tasks alike. */
export function useUnsavedChanges({ onCreateEvent, onCreateTask, settings, userId }: Options) {
  const events = useEventStore(userId);
  const tasks = useTaskStore(userId);

  const entries = useMemo((): UnsavedEntry[] => {
    const decide = (store: Pick<NonNullable<typeof tasks.store>, "dismiss" | "insist" | "retry">, { kind, maybeSaved, op }: Pick<UnsavedEntry, "kind" | "maybeSaved" | "op">) => ({
      dismiss: () => store.dismiss(op), insist: () => store.insist(op), key: `${kind}:${op.id}`, kind, maybeSaved, op, retry: () => store.retry({ op }),
    });
    const { store: eventStore } = events;
    const { store: taskStore } = tasks;
    return [
      ...(eventStore?.failed(events.snapshot) ?? []).map((change): UnsavedEntry => ({
        ...decide(eventStore!, change),
        createAgain: () => onCreateEvent(eventStore!.recreated(change)),
        errorText: (cause) => getEventMutationError(cause, "create").message,
        fields: fieldsOf(change.op, events.snapshot, { label: eventFieldLabel, text: (name, value) => eventFieldText(change.item, name, value, settings) }),
        title: change.item.title,
      })),
      ...(taskStore?.failed(tasks.snapshot) ?? []).map((change): UnsavedEntry => ({
        ...decide(taskStore!, change),
        createAgain: () => onCreateTask(taskStore!.recreated(change)),
        errorText: () => "This task could not be created. Try again.",
        fields: fieldsOf(change.op, tasks.snapshot, { label: taskFieldLabel, text: (name, value) => taskFieldText(name, value, settings) }),
        title: change.item.title,
      })),
    ].sort((one, other) => one.op.since - other.op.since);
  }, [events, onCreateEvent, onCreateTask, settings, tasks]);

  const { news: eventNews } = events.snapshot;
  const { news: taskNews } = tasks.snapshot;
  const maybeSaved = [events.snapshot, tasks.snapshot].some(({ state, unsure }) => state.ops.some((op) => unsure.has(op.id)));
  const waiting = [...unsaved(events.snapshot.state), ...unsaved(tasks.snapshot.state)];
  const count = waiting.length + entries.length;
  return {
    /** How many of them the server may have already. */
    asked: waiting.filter((op) => op.attempts > 0).length + entries.filter((entry) => entry.maybeSaved).length,
    count,
    entries,
    events,
    /** The server refuses this version of the app, and one of the changes may have been saved before. */
    maybeSaved,
    /** One at a time; the other waits for its turn. */
    news: eventNews ?? taskNews,
    /** Something waits that only a newer version of the app can save. */
    outdated: count > 0 && (maybeSaved || events.snapshot.outdated || tasks.snapshot.outdated),
    resume() {
      events.store?.resume();
      tasks.store?.resume();
    },
    states: [events.snapshot.state, tasks.snapshot.state],
    tasks,
    told: () => (eventNews ? events.store : tasks.store)?.told(),
  };
}
