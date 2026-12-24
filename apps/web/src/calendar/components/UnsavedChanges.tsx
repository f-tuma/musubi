import { unsaved, type State } from "@musubi/optimistic";
import { useState, type RefObject } from "react";
import type { ReadProblem } from "~/api/failed-read";
import { Button } from "~/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { InlineError } from "~/components/ui/inline-error";
import { Toast } from "~/components/ui/toast";
import { changeCount } from "../unsaved-news";
import type { UnsavedEntry } from "../use-unsaved-changes";

/** The first repeat is automatic and quick; after it the person is told. */
const QUIET_ATTEMPTS = 2;

function reasonOf({ op }: UnsavedEntry) {
  if (op.state === "gone") return "No longer available.";
  if (op.state === "refused") return op.reason ?? (op.patch ? "The server did not accept this change." : "The server did not accept the deletion.");
  return op.patch ? "Also changed elsewhere." : "Changed elsewhere before it was deleted.";
}

type Summary = { action: "Reload" | "Review" | "Try again" | "Try now"; message: string };

/** One message for everything that is not saved or not read, or nothing. */
function summary(entries: readonly UnsavedEntry[], states: readonly State[], problem?: ReadProblem, unsavedNames?: string): Summary | undefined {
  // A reload loses what is not saved, so every change is named, and what waits
  // for a decision can be read first.
  if (problem?.reload) {
    return {
      action: entries.length ? "Review" : "Reload",
      message: unsavedNames ? `${problem.message} ${unsavedNames}` : problem.message,
    };
  }
  if (entries.length === 1) {
    const [entry] = entries;
    return { action: "Review", message: `“${entry!.title}” was not ${entry!.op.patch ? "saved" : "deleted"}. ${reasonOf(entry!)}` };
  }
  if (entries.length > 1) return { action: "Review", message: `${changeCount(entries.length)} were not saved.` };
  const waiting = states.flatMap((state) =>
    unsaved(state).filter((op) => op.state === "unanswered" || op.attempts > QUIET_ATTEMPTS || state.paused));
  if (waiting.length === 0) return problem ? { action: "Try again", message: problem.message } : undefined;
  return {
    action: problem ? "Try again" : "Try now",
    message: `${problem?.message ?? "Waiting for the server."} ${changeCount(waiting.length)} not saved yet.`,
  };
}

function ChangeFields({ entry }: { entry: UnsavedEntry }) {
  if (entry.fields.length === 0) return null;
  return (
    <dl className="grid gap-2">
      {entry.fields.map(({ label, mine, name, theirs }) => (
        <div className="grid gap-0.5" key={name}>
          <dt className="text-12 text-muted-foreground">{label}</dt>
          <dd className="text-13 wrap-break-word whitespace-pre-wrap text-foreground select-text">
            {entry.op.state === "conflict" ? <span className="text-muted-foreground">Yours: </span> : null}
            {mine}
          </dd>
          {theirs === undefined ? null : (
            <dd className="text-13 wrap-break-word whitespace-pre-wrap text-foreground select-text">
              <span className="text-muted-foreground">Theirs: </span>
              {theirs}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}

function ChangeActions({ entry }: { entry: UnsavedEntry }) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const { op, title } = entry;

  async function createAgain() {
    setCreating(true);
    setError(undefined);
    try {
      await entry.createAgain();
      entry.dismiss();
    } catch (cause) {
      setError(entry.errorText(cause));
      setCreating(false);
    }
  }

  const keep = op.state === "conflict"
    ? { act: entry.insist, label: op.patch ? "Use mine" : "Delete anyway" }
    : op.state === "gone"
      ? { act: () => void createAgain(), label: "Create it again" }
      : { act: entry.retry, label: op.patch ? "Try again" : "Delete again" };
  const drop = !op.patch ? `Keep ${entry.kind}` : op.state === "conflict" ? "Keep theirs" : "Discard";

  return (
    <>
      {error ? <InlineError>{error}</InlineError> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button aria-label={`${drop}: ${title}`} disabled={creating} onClick={entry.dismiss} size="compact" variant="ghost">
          {drop}
        </Button>
        {entry.maybeSaved ? null : (
          <Button aria-label={`${keep.label}: ${title}`} loading={creating} onClick={keep.act} size="compact" variant="secondary">
            {keep.label}
          </Button>
        )}
      </div>
    </>
  );
}

type UnsavedChangesProps = {
  entries: readonly UnsavedEntry[];
  onResume: () => void;
  /** Why the calendar on screen could not be read again, or why only a reload can save. */
  problem?: ReadProblem;
  /** Another notice has the one place on screen. */
  quiet?: boolean;
  returnFocus: RefObject<HTMLElement | null>;
  states: readonly State[];
  /** The changes that the server does not have, in one sentence. */
  unsavedNames?: string;
};

/**
 * Changes that the server did not take, and a refresh that failed. However much
 * there is, it is one notice and one polite announcement; the dialog keeps what
 * the person entered until they decide about it.
 */
export function UnsavedChanges({ entries, onResume, problem, quiet = false, returnFocus, states, unsavedNames }: UnsavedChangesProps) {
  const [reviewing, setReviewing] = useState(false);
  if (reviewing && entries.length === 0) setReviewing(false);
  const notice = summary(entries, states, problem, unsavedNames);
  const act = { Reload: () => window.location.reload(), Review: () => setReviewing(true), "Try again": onResume, "Try now": onResume };

  return (
    <>
      {/* Mounted before there is news: a region that arrives with its text is
          not read out by every screen reader. */}
      <p aria-atomic="true" aria-live="polite" className="sr-only" data-unsaved-changes="">
        {notice?.message}
      </p>
      {notice && !quiet && !reviewing ? (
        <Toast
          action={{ label: notice.action, onClick: act[notice.action] }}
          announce={false}
          message={notice.message}
          placement="workspace"
          tone="error"
        />
      ) : null}
      <Dialog onOpenChange={setReviewing} open={reviewing && entries.length > 0}>
        <DialogContent returnFocus={returnFocus} size="form">
          <DialogHeader>
            <DialogTitle>Unsaved changes</DialogTitle>
            {problem?.reload ? <DialogDescription>{notice?.message}</DialogDescription> : null}
          </DialogHeader>
          <DialogBody>
            <ul className="grid divide-y divide-border-subtle">
              {entries.map((entry) => (
                <li className="grid gap-3 py-4 first:pt-0 last:pb-0" key={entry.key}>
                  <div className="grid gap-0.5">
                    <h3 className="text-14 font-medium wrap-break-word text-foreground">{entry.op.patch ? entry.title : `Delete “${entry.title}”`}</h3>
                    <p className="text-13 text-muted-foreground">{reasonOf(entry)}</p>
                  </div>
                  <ChangeFields entry={entry} />
                  <ChangeActions entry={entry} />
                </li>
              ))}
            </ul>
          </DialogBody>
          {problem?.reload ? (
            <DialogFooter>
              <Button onClick={act.Reload}>Reload</Button>
            </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
