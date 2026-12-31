import { searched, searchedMeetings } from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import { Plus, Search } from "lucide-react";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import { Empty } from "~/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { ItemGroup } from "~/components/ui/item";
import { RowAction } from "~/components/ui/row";
import { SectionLabel } from "~/components/ui/section-label";
import { MeetingBlock } from "./MeetingBlock";
import { PersonFace } from "./PersonFace";

const PEOPLE_SHOWN = 20;
const MEETINGS_SHOWN = 8;

type PeopleSearchProps = {
  onMeetingOpen: (id: string) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  /** What opened the search. The focus goes back there. */
  returnFocus: HTMLElement | null;
  space: PeopleSpace;
};

function SearchBody({ inputRef, onMeetingOpen, onOpenChange, space }: Omit<PeopleSearchProps, "open" | "returnFocus"> & { inputRef: React.RefObject<HTMLInputElement | null> }) {
  const { all, nameOf, now, select, soonest, startNew, state, writableBooks, words: { t } } = space;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const name = query.trim();
  // Before anything is typed: whom I meet soon.
  const people = useMemo(() => (name ? searched(all, name).slice(0, PEOPLE_SHOWN) : soonest.map(({ item }) => item)), [all, name, soonest]);
  const meetings = useMemo(() => searchedMeetings(state.meetings, query, now).slice(0, MEETINGS_SHOWN), [state.meetings, query, now]);
  const canAdd = name !== "" && writableBooks.length > 0;
  const run = (action: () => void) => () => { onOpenChange(false); action(); };
  const actions = [
    ...people.map(entry => run(() => select(entry.id))),
    ...meetings.map(meeting => run(() => onMeetingOpen(meeting.id))),
    ...(canAdd ? [run(() => startNew(name))] : []),
  ];
  const current = Math.min(active, actions.length - 1);
  const mark = (index: number) => ({ "data-active": current === index || undefined, "data-result": index, onFocus: () => setActive(index) });

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || actions.length === 0) return;
    const isTyping = event.target === inputRef.current;
    if (event.key === "Enter" && isTyping) {
      event.preventDefault();
      actions[current]?.();
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (current + step + actions.length) % actions.length;
    setActive(next);
    const target = listRef.current?.querySelector<HTMLElement>(`[data-result="${next}"]`);
    target?.scrollIntoView?.({ block: "nearest" });
    if (!isTyping) target?.focus();
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-5" ref={listRef} onKeyDown={keyboard}>
      <DialogTitle className="sr-only">{t("search.label")}</DialogTitle>
      <InputGroup className="mr-12 w-auto">
        <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput aria-label={t("search.label")} placeholder={t("search.placeholder")} ref={inputRef} type="search" value={query} onChange={event => { setQuery(event.target.value); setActive(0); }} />
      </InputGroup>
      <div className="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto overscroll-contain">
        {people.length > 0 ? (
          <section aria-label={t(name ? "search.people" : "soon")} className="grid gap-2">
            <SectionLabel>{t(name ? "search.people" : "soon")}</SectionLabel>
            <ItemGroup variant="tiles">
              {people.map((entry, index) => (
                <RowAction
                  {...mark(index)}
                  detail={entry.work || undefined}
                  icon={<PersonFace entry={entry} />}
                  key={entry.id}
                  label={<span className="truncate">{nameOf(entry)}</span>}
                  selected={current === index}
                  showChevron={false}
                  size="compact"
                  onClick={actions[index]}
                />
              ))}
            </ItemGroup>
          </section>
        ) : null}
        {meetings.length > 0 ? (
          <section aria-label={t("search.calendar")} className="grid gap-2">
            <SectionLabel>{t("search.calendar")}</SectionLabel>
            <div className="grid gap-1.5">
              {meetings.map((meeting, index) => (
                <div className="rounded-button p-1 has-data-active:bg-primary" key={meeting.id}>
                  <MeetingBlock {...mark(people.length + index)} meeting={meeting} space={space} onOpen={actions[people.length + index]!} />
                </div>
              ))}
            </div>
          </section>
        ) : null}
        {name && people.length + meetings.length === 0 ? <Empty title={t("search.none")} /> : null}
      </div>
      <p aria-live="polite" className="sr-only">{name ? t("count", { count: people.length }) : ""}</p>
      {canAdd ? (
        <Button {...mark(actions.length - 1)} variant={current === actions.length - 1 ? "primary" : "secondary"} onClick={actions[actions.length - 1]}>
          <Plus aria-hidden="true" /><span className="truncate">{t("search.add", { query: name })}</span>
        </Button>
      ) : null}
    </div>
  );
}

/** One window for looking up. What belongs to People comes first. */
export function PeopleSearch({ onOpenChange, open, returnFocus, ...body }: PeopleSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} closeLabel={body.space.words.t("search.close")} initialFocus={inputRef} returnFocus={returnFocus} size="default" tall>
        <SearchBody {...body} inputRef={inputRef} onOpenChange={onOpenChange} />
      </DialogContent>
    </Dialog>
  );
}
