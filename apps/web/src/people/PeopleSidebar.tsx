import type { PeopleView } from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import { Cloud, CloudAlert, Star, Tag, UsersRound, type LucideIcon } from "lucide-react";
import { useId, type ReactNode } from "react";
import { Button } from "~/components/ui/button";

type SideRowProps = { countText: string; icon: LucideIcon; isCurrent: boolean; label: string; note?: string; onSelect: () => void };

function SideRow({ countText, icon: Icon, isCurrent, label, note, onSelect }: SideRowProps) {
  return (
    <li>
      <button
        aria-current={isCurrent || undefined}
        className="flex h-control-compact w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-button px-3 text-left text-14 text-muted-foreground transition-colors duration-fast hover:bg-hover active:bg-press aria-current:bg-panel aria-current:font-semibold aria-current:text-foreground"
        title={note}
        type="button"
        onClick={onSelect}
      >
        <Icon aria-hidden="true" className="size-4.5 flex-none" strokeWidth={1.7} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {note ? <span className="sr-only">{note}</span> : null}
        <span className="flex-none text-13 tabular-nums">{countText}</span>
      </button>
    </li>
  );
}

function SidePart({ children, title }: { children: ReactNode; title: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid grid-cols-1 gap-1">
      <h2 className="px-1.5 py-1 text-14 font-semibold text-foreground" id={id}>{title}</h2>
      <ul className="grid grid-cols-1 gap-0.5">{children}</ul>
    </section>
  );
}

/** The left column of People: everybody, groups, and where people are saved. */
export function PeopleSidebar({ space }: { space: PeopleSpace }) {
  const { counts, pairs, show, state, view, words: { format, t } } = space;
  const row = (next: PeopleView) => ({
    isCurrent: next.kind === view.kind && ("id" in next ? next.id : null) === ("id" in view ? view.id : null),
    onSelect: () => show(next),
  });
  return (
    <nav aria-label={t("sections")} className="grid grid-cols-1 content-start gap-5">
      <SidePart title={t("title")}>
        <SideRow countText={format.number(counts.all)} icon={UsersRound} label={t("all")} {...row({ kind: "all" })} />
        <SideRow countText={format.number(counts.favourites)} icon={Star} label={t("favourites")} {...row({ kind: "favourites" })} />
      </SidePart>
      {state.groups.length > 0 ? (
        <SidePart title={t("groups")}>
          {state.groups.map(group => (
            <SideRow countText={format.number(counts.group(group.id))} icon={Tag} key={group.id} label={group.card.name?.trim() || t("noName")} {...row({ kind: "group", id: group.id })} />
          ))}
        </SidePart>
      ) : null}
      {state.books.length > 0 ? (
        <SidePart title={t("savedIn")}>
          {state.books.map(book => (
            <SideRow
              countText={format.number(counts.book(book.id))}
              icon={book.needsSignIn ? CloudAlert : Cloud}
              key={book.id}
              label={book.name}
              note={book.needsSignIn ? t("signIn.needed", { book: book.name }) : undefined}
              {...row({ kind: "book", id: book.id })}
            />
          ))}
        </SidePart>
      ) : null}
      {pairs.length > 0 && view.kind !== "pairs" ? (
        <section className="grid gap-3 rounded-control bg-panel p-3.5">
          <p className="text-14 font-semibold text-foreground">{t("twice.offer", { count: pairs.length })}</p>
          <Button size="compact" variant="secondary" onClick={() => show({ kind: "pairs" })}>{t("twice.open")}</Button>
        </section>
      ) : null}
    </nav>
  );
}
