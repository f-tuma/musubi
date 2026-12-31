import {
  addressLine, birthday, booksOf, mailURL, mainEmail, mainPhone, meetingsWith, phoneURL, reachKind, writableCards,
  type PersonEntry, type StoredCard,
} from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import { ArrowLeft, CalendarPlus, Mail, MapPin, Pencil, Phone, Printer, Star, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Item, ItemContent, ItemGroup, ItemMedia, ItemPanel, ItemTitle, ItemValue } from "~/components/ui/item";
import { MeetingBlock } from "./MeetingBlock";
import { PersonFace } from "./PersonFace";

export function CardPart({ children, title }: { children: ReactNode; title: string }) {
  return (
    <section className="grid min-w-0 gap-2.5">
      <h3 className="text-14 font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** One way to reach a person. Pressing it does what the button above does. */
export function ReachRow({ href, icon: Icon, kind, text }: { href?: string; icon: LucideIcon; kind?: string; text: string }) {
  const content = (
    <>
      <ItemMedia><Icon strokeWidth={1.7} /></ItemMedia>
      <ItemContent><ItemTitle><span className="min-w-0 wrap-anywhere">{text}</span></ItemTitle></ItemContent>
      {kind ? <ItemValue>{kind}</ItemValue> : null}
    </>
  );
  return href ? <Item asChild interactive size="compact"><a href={href}>{content}</a></Item> : <Item size="compact">{content}</Item>;
}

/** What an account did not take of the last change, and what can be done about it. */
function RefusedChange({ entry, space, stored }: { entry: PersonEntry; space: PeopleSpace; stored: StoredCard }) {
  const { state, tryAgain, giveUp, separate, words: { fields, format, t } } = space;
  const book = state.books.find(item => item.id === stored.bookID);
  const others = booksOf(entry.person, state.books).filter(item => item.id !== stored.bookID);
  const isJoined = entry.person.cards.length > 1;
  return (
    <section className="grid gap-3 rounded-control bg-panel p-4" role="status">
      <div className="grid gap-1">
        <h3 className="text-14 font-semibold text-foreground">{t("refused.title", { book: book?.name ?? "", fields: fields(stored.refused ?? []) })}</h3>
        <p className="text-13 leading-normal text-muted-foreground">
          {others.length > 0 ? t("refused.text", { books: format.list(others.map(item => item.name)) }) : t("refused.alone")}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="compact" variant="primary" onClick={() => tryAgain(entry.id)}>{t("refused.tryAgain")}</Button>
        <Button size="compact" variant="ghost" onClick={() => (isJoined ? separate(entry.id) : giveUp(entry.id))}>
          {t(isJoined ? "refused.undoJoin" : "refused.giveUp")}
        </Button>
      </div>
    </section>
  );
}

const NEXT_SHOWN = 3;

function Together({ entry, onMeetingOpen, space }: { entry: PersonEntry; onMeetingOpen: (id: string) => void; space: PeopleSpace }) {
  const [showsAll, setShowsAll] = useState(false);
  const { byEmail, now, timeZone, words: { t } } = space;
  const { next, past } = meetingsWith(entry.card, byEmail, now, timeZone);
  if (next.length + past.length === 0) return null;
  const shown = showsAll ? [...next, ...past] : [...next.slice(0, NEXT_SHOWN), ...past.slice(0, 1)];
  return (
    <CardPart title={t("card.together")}>
      <div className="grid gap-1.5">
        {shown.map(meeting => <MeetingBlock key={meeting.id} meeting={meeting} space={space} withLeft onOpen={onMeetingOpen} />)}
      </div>
      {shown.length < next.length + past.length ? (
        <Button className="justify-self-start" size="compact" variant="secondary" onClick={() => setShowsAll(true)}>
          {t(next.length > NEXT_SHOWN ? "card.allMeetings" : "card.older")}
        </Button>
      ) : null}
    </CardPart>
  );
}

export function PersonCard({ entry, onMeetingOpen, space }: { entry: PersonEntry; onMeetingOpen: (id: string) => void; space: PeopleSpace }) {
  const { nameOf, select, separate, setFavourite, startEdit, startPlan, state, words } = space, { t } = words;
  const { card, person } = entry;
  const name = nameOf(entry);
  const phone = mainPhone(card), email = mainEmail(card), born = birthday(card);
  const canPlan = state.calendars.some(calendar => calendar.canWrite);
  const books = booksOf(person, state.books), bookNames = words.format.list(books.map(book => book.name));
  const canEdit = writableCards(person, state.books).length > 0;
  const addresses = (card.addresses ?? []).map(address => ({ kind: words.kindOnCard(reachKind(address)), text: addressLine(address) })).filter(address => address.text);
  const hasReach = (card.phones?.length ?? 0) + (card.emails?.length ?? 0) + addresses.length > 0;

  return (
    <ItemPanel aria-label={name}>
      <header className="flex items-start gap-4">
        <Button aria-label={t("card.back")} className="md:hidden" data-people-home size="icon-compact" variant="ghost" onClick={() => select(null)}><ArrowLeft aria-hidden="true" /></Button>
        <PersonFace entry={entry} size="card" />
        <div className="grid min-w-0 flex-1 gap-1 self-center">
          <h2 className="font-display text-24 leading-tight font-bold wrap-anywhere text-foreground lg:text-28">{name}</h2>
          {entry.work ? <p className="text-14 leading-snug wrap-anywhere text-muted-foreground">{entry.work}</p> : null}
        </div>
        <Button
          aria-label={t(person.favourite ? "card.unstar" : "card.star")}
          size="icon-compact"
          title={t(person.favourite ? "card.unstar" : "card.star")}
          variant="ghost"
          onClick={() => setFavourite(person.id, !person.favourite)}
        >
          <Star aria-hidden="true" className="size-5 text-foreground" fill={person.favourite ? "currentColor" : "none"} strokeWidth={1.7} />
        </Button>
      </header>
      {phone || email || canPlan ? (
        <div className="grid auto-cols-fr grid-flow-col gap-2">
          {phone ? <Button asChild variant="secondary"><a href={phoneURL(phone.number)}><Phone aria-hidden="true" />{t("card.call")}</a></Button> : null}
          {email ? <Button asChild variant="secondary"><a href={mailURL([email.address])}><Mail aria-hidden="true" />{t("card.write")}</a></Button> : null}
          {canPlan ? <Button variant="secondary" onClick={() => startPlan(person.id)}><CalendarPlus aria-hidden="true" />{t("card.plan")}</Button> : null}
        </div>
      ) : null}
      {person.cards.filter(stored => stored.refused?.length).map(stored => <RefusedChange entry={entry} key={stored.id} space={space} stored={stored} />)}
      {hasReach ? (
        <CardPart title={t("card.reach")}>
          <ItemGroup variant="panel">
            {card.phones?.map(item => (
              <ReachRow
                href={item.features?.includes("fax") ? undefined : phoneURL(item.number)}
                icon={item.features?.includes("fax") ? Printer : Phone}
                key={item.number}
                kind={words.kindOnCard(reachKind(item))}
                text={item.number}
              />
            ))}
            {card.emails?.map(item => <ReachRow href={mailURL([item.address])} icon={Mail} key={item.address} kind={words.kindOnCard(reachKind(item))} text={item.address} />)}
            {addresses.map(item => <ReachRow icon={MapPin} key={item.text} kind={item.kind} text={item.text} />)}
          </ItemGroup>
        </CardPart>
      ) : null}
      <Together entry={entry} key={entry.id} space={space} onMeetingOpen={onMeetingOpen} />
      {card.notes?.length ? (
        <CardPart title={t("form.note")}>
          <p className="text-14 leading-normal wrap-anywhere whitespace-pre-line text-foreground">{card.notes.join("\n\n")}</p>
        </CardPart>
      ) : null}
      <footer className="mt-auto flex items-end justify-between gap-4">
        <div className="grid min-w-0 gap-1">
          {born ? <p className="text-14 font-semibold text-foreground">{t("card.born", { date: words.birthday(born) })}</p> : null}
          <p className="text-13 leading-normal wrap-anywhere text-muted-foreground">{t(canEdit ? "card.savedIn" : "card.readOnly", { books: bookNames })}</p>
          {person.cards.length > 1 ? <Button className="justify-self-start" size="compact" variant="link" onClick={() => separate(person.id)}>{t("twice.undoJoin")}</Button> : null}
        </div>
        {canEdit ? <Button data-people-home variant="secondary" onClick={startEdit}><Pencil aria-hidden="true" />{t("card.edit")}</Button> : null}
      </footer>
    </ItemPanel>
  );
}
