import type { PersonEntry } from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import { memo, useId, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ItemGroup } from "~/components/ui/item";
import { RowAction } from "~/components/ui/row";
import { PersonFace } from "./PersonFace";

type PersonRowProps = { detail: string; entry: PersonEntry; isTabStop: boolean; name: string; selected: boolean };

/** Drawn again only when the person or the selection changes: a list may hold thousands. */
const PersonRow = memo(function PersonRow({ detail, entry, isTabStop, name, selected }: PersonRowProps) {
  return (
    <div className="long-list-row">
      <RowAction
        aria-current={selected || undefined}
        data-person={entry.id}
        detail={detail || undefined}
        icon={<PersonFace entry={entry} />}
        label={<span className="truncate">{name}</span>}
        selected={selected}
        showChevron={false}
        size="compact"
        tabIndex={isTabStop ? 0 : -1}
      />
    </div>
  );
});

function ListPart({ children, title }: { children: ReactNode; title: string }) {
  const id = useId();
  return (
    <ItemGroup aria-labelledby={id} role="group" variant="tiles">
      <h3 className="px-3 pt-2 pb-1 text-14 font-semibold text-foreground" id={id}>{title}</h3>
      {children}
    </ItemGroup>
  );
}

const rowOf = (target: EventTarget) => (target instanceof Element ? target.closest<HTMLElement>("[data-person]") : null);

/** One Tab stop. Arrows walk the rows, Home and End go to the ends. */
function moveInList(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-person]")];
  const from = rows.indexOf(rowOf(event.target)!);
  const to = { ArrowDown: from + 1, ArrowUp: from - 1, Home: 0, End: rows.length - 1 }[event.key];
  if (from < 0 || to === undefined) return;
  event.preventDefault();
  rows[to]?.focus();
}

/** Everybody on show, under letters. Those I meet soon come first. A group is one list. */
export function PeopleList({ space, selectedID }: { space: PeopleSpace; selectedID: string | null }) {
  const { nameOf, now, sections, select, shown, soon, view, words } = space;
  const firstID = soon[0]?.item.id ?? shown[0]?.id;
  // The open person may be in the list twice; the keyboard stops at the first.
  const stopID = selectedID !== null && shown.some(entry => entry.id === selectedID) ? selectedID : firstID;
  const stopIsSoon = soon.some(({ item }) => item.id === stopID);
  const soonRows = soon.map(({ item, meeting }) => (
    <PersonRow
      detail={words.t("when.meeting", { title: words.title(meeting), when: words.when(meeting, now) })}
      entry={item}
      isTabStop={item.id === stopID}
      key={item.id}
      name={nameOf(item)}
      selected={item.id === selectedID}
    />
  ));
  const rowFor = (entry: PersonEntry) => (
    <PersonRow
      detail={entry.work}
      entry={entry}
      isTabStop={!stopIsSoon && entry.id === stopID}
      key={entry.id}
      name={nameOf(entry)}
      selected={entry.id === selectedID}
    />
  );
  return (
    <div
      aria-label={words.t("list")}
      className="grid gap-2.5"
      role="group"
      onClick={(event: MouseEvent) => {
        const id = rowOf(event.target)?.dataset.person;
        if (id) select(id);
      }}
      onKeyDown={moveInList}
    >
      {view.kind === "group" ? (
        <ItemGroup variant="tiles">{soonRows}{sections.flatMap(section => section.entries.map(rowFor))}</ItemGroup>
      ) : (
        <>
          {soon.length > 0 ? <ListPart title={words.t("soon")}>{soonRows}</ListPart> : null}
          {sections.map(section => (
            <ListPart key={section.letter} title={section.letter === "#" ? words.t("letter.other") : section.letter}>{section.entries.map(rowFor)}</ListPart>
          ))}
        </>
      )}
    </div>
  );
}
