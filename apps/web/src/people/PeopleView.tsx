import { useLongWait, useNoticeTimeout, type PeopleSpace } from "@musubi/people/react";
import { Cloud, UsersRound } from "lucide-react";
import { useEffect, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { Empty } from "~/components/ui/empty";
import { ItemPanel } from "~/components/ui/item";
import { Toast } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { GroupCard } from "./GroupCard";
import { PeopleList } from "./PeopleList";
import { PeopleTwice } from "./PeopleTwice";
import { PersonCard } from "./PersonCard";
import { PersonForm } from "./PersonForm";
import { PlanMeeting } from "./PlanMeeting";
import { usePeopleFocus } from "./use-people-focus";

/** Where the list and the card stand side by side: `md` of the theme. */
const WIDE_QUERY = "(min-width: 64rem)";
const subscribeToWidth = (listener: () => void) => {
  const query = window.matchMedia(WIDE_QUERY);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
};
const isWideNow = () => window.matchMedia(WIDE_QUERY).matches;

export type PeopleViewProps = {
  space: PeopleSpace;
  /** The title row of the frame. It stands over the list; the card reaches the top. */
  header: ReactNode;
  onConnect: () => void;
  onMeetingOpen: (id: string) => void;
  onSignIn: (bookID: string) => void;
};

/** What is true about the whole list: how old it is, and who has to sign in. */
function ListNotes({ onSignIn, space }: Pick<PeopleViewProps, "onSignIn" | "space">) {
  const { state, view, words: { t, time } } = space, { offline } = state;
  const signedOut = state.books.filter(book => book.needsSignIn && (view.kind !== "book" || view.id === book.id));
  if (!offline && signedOut.length === 0) return null;
  return (
    <div className="grid gap-2 px-3 pb-3 text-13 text-muted-foreground">
      {offline ? (
        <p role="status">
          {offline.waiting > 0 ? t("offlineWaiting", { count: offline.waiting, time: time(offline.since) }) : t("offline", { time: time(offline.since) })}
        </p>
      ) : null}
      {signedOut.map(book => (
        <div className="flex items-center justify-between gap-3" key={book.id}>
          <p className="min-w-0 wrap-anywhere">{t("signIn.needed", { book: book.name })}</p>
          <Button size="compact" variant="secondary" onClick={() => onSignIn(book.id)}>{t("signIn.again")}</Button>
        </div>
      ))}
    </div>
  );
}

function NobodyHere({ onConnect, space }: Pick<PeopleViewProps, "onConnect" | "space">) {
  const { heading, startNew, state, view, writableBooks, words: { t } } = space;
  const waits = useLongWait(!state.isLoaded);
  if (!state.isLoaded) return waits ? <p className="p-6 text-center text-14 text-muted-foreground" role="status">{t("loading")}</p> : null;
  if (state.books.length === 0) {
    return <Empty action={<Button onClick={onConnect}>{t("empty.connect.action")}</Button>} description={t("empty.connect.text")} icon={<Cloud />} title={t("empty.connect.title")} />;
  }
  if (view.kind === "favourites") return <Empty description={t("empty.favourites.text")} title={t("empty.favourites.title")} />;
  if (view.kind === "group") return <Empty title={t("empty.group.title")} />;
  if (view.kind === "book") return <Empty title={t("empty.book.title", { book: heading })} />;
  return (
    <Empty
      action={writableBooks.length > 0 ? <Button onClick={() => startNew()}>{t("empty.all.action")}</Button> : undefined}
      icon={<UsersRound />}
      title={t("empty.all.title")}
    />
  );
}

function LeaveQuestion({ returnFocus, space }: { returnFocus: RefObject<HTMLElement | null>; space: PeopleSpace }) {
  const { leaving, words: { t } } = space;
  return (
    <ConfirmationDialog
      cancelLabel={t("form.leave.stay")}
      closeLabel={t("plan.close")}
      confirmLabel={t("form.leave.discard")}
      open={leaving !== null}
      returnFocus={returnFocus}
      title={t("form.leave.title")}
      onConfirm={() => leaving?.discard()}
      onOpenChange={open => { if (!open) leaving?.stay(); }}
    />
  );
}

function Notice({ space }: { space: PeopleSpace }) {
  const { dismissNotice, notice, words: { t } } = space;
  useNoticeTimeout(notice, dismissNotice);
  const undo = notice?.undo;
  if (!notice) return null;
  return <Toast action={undo && { label: t("remove.undo"), onClick: () => { undo(); dismissNotice(); } }} message={notice.text} placement="workspace" />;
}

/** The main plane of People: who is there on the left, one of them on the right. */
export function PeopleView({ header, onConnect, onMeetingOpen, onSignIn, space }: PeopleViewProps) {
  const { first, mode, open, select, shown, state, view, words: { t } } = space;
  const isWide = useSyncExternalStore(subscribeToWidth, isWideNow, () => true);
  const isWriting = mode !== "card";
  const { home, plane } = usePeopleFocus(open?.id ?? null, mode);
  const group = view.kind === "group" ? state.groups.find(item => item.id === view.id) : undefined;
  const isEmpty = shown.length === 0;

  // Where both fit, the card is always in sight. A group has a card of its own.
  const opens = isWide && !open && !isWriting && view.kind !== "group" && view.kind !== "pairs" ? first?.id : undefined;
  useEffect(() => { if (opens) select(opens); }, [opens, select]);

  if (view.kind === "pairs") {
    return (
      <div className="h-full overflow-y-auto p-4">
        {header}
        <PeopleTwice space={space} />
        <Notice space={space} />
      </div>
    );
  }

  const isOver = isWriting || open !== null;
  const side = isWriting ? <PersonForm entry={mode === "new" ? null : open} key={`${mode} ${open?.id}`} space={space} />
    : open ? <PersonCard entry={open} key={open.id} space={space} onMeetingOpen={onMeetingOpen} />
    : group ? <GroupCard group={group} space={space} />
    : isEmpty ? null
    : <ItemPanel className="flex-1 justify-center"><Empty title={t("empty.card.title")} /></ItemPanel>;

  return (
    <div className={cn("grid h-full min-h-0 grid-rows-1 gap-4 p-4", side && "md:grid-cols-2")} ref={plane} onFocus={event => { if (event.currentTarget.contains(event.target)) home.remember(event.target); }}>
      <div className={cn("flex min-h-0 flex-col", isOver && "max-md:hidden")}>
        {header}
        <ListNotes space={space} onSignIn={onSignIn} />
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {group && !isWide && !isEmpty ? <div className="pb-2.5"><GroupCard group={group} space={space} /></div> : null}
          {isEmpty ? <NobodyHere space={space} onConnect={onConnect} /> : <PeopleList selectedID={mode === "new" ? null : open?.id ?? null} space={space} />}
        </div>
      </div>
      {side ? <div className={cn("flex min-h-0 flex-col overflow-y-auto overscroll-contain *:flex-none *:min-h-full", !isOver && "max-md:hidden")}>{side}</div> : null}
      <PlanMeeting returnFocus={home} space={space} />
      <LeaveQuestion returnFocus={home} space={space} />
      <Notice space={space} />
    </div>
  );
}
