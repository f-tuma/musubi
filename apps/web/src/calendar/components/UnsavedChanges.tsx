import { unsaved } from "@musubi/optimistic";
import { hasKnownEventTime, type Event, type Settings } from "@musubi/types";
import { useState, type RefObject } from "react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { InlineError } from "~/components/ui/inline-error";
import { Toast } from "~/components/ui/toast";
import { getEventDateLabel, getEventRangeLabel } from "../calendar-math";
import { withFields, type ShownField } from "../event-fields";
import { getEventMutationError } from "../event-permissions";
import type { EventStore, EventStoreSnapshot, FailedChange } from "../event-store";

const FIELD_LABELS: Record<ShownField, string> = {
  color: "Colour",
  description: "Notes",
  location: "Location",
  time: "Time",
  title: "Title",
  url: "Link",
};

/** The first repeat is automatic and quick; after it the person is told. */
const QUIET_ATTEMPTS = 2;

function plural(count: number) {
  return count === 1 ? "1 change" : `${count} changes`;
}

function reasonOf({ op }: FailedChange) {
  if (op.state === "gone") return "Deleted elsewhere.";
  if (op.state === "refused") return op.reason ?? "The server did not accept this change.";
  return op.patch ? "Also changed elsewhere." : "Changed elsewhere before it was deleted.";
}

/** One sentence for everything that is not saved, or nothing. */
function summary(failed: readonly FailedChange[], { state }: EventStoreSnapshot) {
  if (failed.length === 1) {
    const [change] = failed;
    return { message: `“${change!.event.title}” was not saved. ${reasonOf(change!)}`, review: true };
  }
  if (failed.length > 1) return { message: `${plural(failed.length)} were not saved.`, review: true };
  const waiting = unsaved(state).filter((op) => op.state === "unanswered" || op.attempts > QUIET_ATTEMPTS || state.paused);
  if (waiting.length === 0) return undefined;
  return { message: `Waiting for the server. ${plural(waiting.length)} not saved yet.`, review: false };
}

function fieldText(event: Event, field: ShownField, value: unknown, timeFormat: Settings["timeFormat"]) {
  if (value === null || value === undefined || value === "") return "Empty";
  if (field !== "time") return String(value);
  const at = withFields(event, { time: value });
  const range = `${getEventDateLabel(at)}, ${getEventRangeLabel(at, timeFormat)}`;
  return hasKnownEventTime(at) && at.timeModel!.kind === "zoned" ? `${range} (${at.timeModel!.timeZone})` : range;
}

function ChangeFields({ change, theirs, timeFormat }: { change: FailedChange; theirs: Readonly<Record<string, unknown>> | null | undefined; timeFormat: Settings["timeFormat"] }) {
  const { event, op } = change;
  if (!op.patch) return null;
  return (
    <dl className="grid gap-2">
      {(Object.keys(op.patch) as ShownField[]).map((field) => (
        <div className="grid gap-0.5" key={field}>
          <dt className="text-12 text-muted-foreground">{FIELD_LABELS[field]}</dt>
          <dd className="text-13 wrap-break-word whitespace-pre-wrap text-foreground select-text">
            {op.state === "conflict" ? <span className="text-muted-foreground">Yours: </span> : null}
            {fieldText(event, field, op.patch![field], timeFormat)}
          </dd>
          {op.state === "conflict" && theirs ? (
            <dd className="text-13 wrap-break-word whitespace-pre-wrap text-foreground select-text">
              <span className="text-muted-foreground">Theirs: </span>
              {fieldText(event, field, theirs[field], timeFormat)}
            </dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}

type ChangeActionsProps = {
  change: FailedChange;
  onCreateEvent: (event: Event) => Promise<unknown>;
  store: EventStore;
};

function ChangeActions({ change, onCreateEvent, store }: ChangeActionsProps) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const { op } = change;

  async function createAgain() {
    setCreating(true);
    setError(undefined);
    try {
      await onCreateEvent(store.recreated(change));
      store.dismiss(op);
    } catch (cause) {
      setError(getEventMutationError(cause, "create").message);
      setCreating(false);
    }
  }

  const keep = op.state === "conflict"
    ? { act: () => store.insist(op), label: op.patch ? "Use mine" : "Delete anyway" }
    : op.state === "gone"
      ? { act: () => void createAgain(), label: "Create it again" }
      : { act: () => store.retry(change), label: "Try again" };
  const drop = op.state === "conflict" ? (op.patch ? "Keep theirs" : "Keep event") : "Discard";
  const title = change.event.title;

  return (
    <>
      {error ? <InlineError>{error}</InlineError> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button aria-label={`${drop}: ${title}`} disabled={creating} onClick={() => store.dismiss(op)} size="compact" variant="ghost">
          {drop}
        </Button>
        <Button aria-label={`${keep.label}: ${title}`} loading={creating} onClick={keep.act} size="compact" variant="secondary">
          {keep.label}
        </Button>
      </div>
    </>
  );
}

type UnsavedChangesProps = {
  changes: EventStoreSnapshot;
  failed: readonly FailedChange[];
  onCreateEvent: (event: Event) => Promise<unknown>;
  /** Another notice has the one place on screen. */
  quiet?: boolean;
  returnFocus: RefObject<HTMLElement | null>;
  store: EventStore;
  timeFormat: Settings["timeFormat"];
};

/**
 * Changes that the server did not take. However many there are, they are one
 * notice and one polite announcement; the dialog keeps what the person entered
 * until they decide about it.
 */
export function UnsavedChanges({ changes, failed, onCreateEvent, quiet = false, returnFocus, store, timeFormat }: UnsavedChangesProps) {
  const [reviewing, setReviewing] = useState(false);
  if (reviewing && failed.length === 0) setReviewing(false);
  const notice = summary(failed, changes);

  return (
    <>
      {/* Mounted before there is news: a region that arrives with its text is
          not read out by every screen reader. */}
      <p aria-atomic="true" aria-live="polite" className="sr-only" data-unsaved-changes="">
        {notice?.message}
      </p>
      {notice && !quiet && !reviewing ? (
        <Toast
          action={notice.review
            ? { label: "Review", onClick: () => setReviewing(true) }
            : { label: "Try now", onClick: () => store.resume() }}
          announce={false}
          message={notice.message}
          placement="workspace"
          tone="error"
        />
      ) : null}
      <Dialog onOpenChange={setReviewing} open={reviewing && failed.length > 0}>
        <DialogContent returnFocus={returnFocus} size="form">
          <DialogHeader>
            <DialogTitle>Unsaved changes</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <ul className="grid divide-y divide-border-subtle">
              {failed.map((change) => (
                <li className="grid gap-3 py-4 first:pt-0 last:pb-0" key={change.op.id}>
                  <div className="grid gap-0.5">
                    <h3 className="text-14 font-medium wrap-break-word text-foreground">{change.event.title}</h3>
                    <p className="text-13 text-muted-foreground">{reasonOf(change)}</p>
                  </div>
                  <ChangeFields change={change} theirs={changes.state.documents[change.op.entity]?.fields} timeFormat={timeFormat} />
                  <ChangeActions change={change} onCreateEvent={onCreateEvent} store={store} />
                </li>
              ))}
            </ul>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
