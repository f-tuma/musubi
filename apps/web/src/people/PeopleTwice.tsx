import {
  addressLine, birthday, birthdayChoices, booksOf, emailKey, joined, nameChoices, personEntry, phoneKey, givenName,
  type Pair, type Person, type PersonEntry, type StoredCard,
} from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import { Cake, Link2, Mail, MapPin, Phone, UsersRound, BriefcaseBusiness, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Empty } from "~/components/ui/empty";
import { FieldLegend, FieldSet } from "~/components/ui/field";
import { ItemGroup, ItemPanel } from "~/components/ui/item";
import { Segmented } from "~/components/ui/segmented";
import { cn } from "~/lib/utils";
import { ReachRow } from "./PersonCard";
import { PersonFace } from "./PersonFace";
import { isLost } from "./use-people-focus";

/** What a card says, one thing on a line. With a `pair`, only what both have stands out. */
function CardLines({ entry, pair, space }: { entry: PersonEntry; pair?: Pair; space: PeopleSpace }) {
  const { words } = space, { card } = entry, born = birthday(card);
  const line = (icon: LucideIcon, text: string, isSame = false) => (
    <div className={cn("grid", isSame && "rounded-button bg-panel")} key={text}>
      <ReachRow icon={icon} kind={isSame ? words.t("twice.same") : undefined} text={text} />
    </div>
  );
  const lines = (
    <>
      {card.phones?.map(({ number }) => line(Phone, number, pair?.phones.includes(phoneKey(number) ?? "")))}
      {card.emails?.map(({ address }) => line(Mail, address, pair?.emails.includes(emailKey(address))))}
      {card.addresses?.map(address => line(MapPin, addressLine(address)))}
      {pair && entry.work ? line(BriefcaseBusiness, entry.work) : null}
      {born ? line(Cake, words.birthday(born)) : null}
    </>
  );
  return pair ? <div className="-mx-3 grid gap-1">{lines}</div> : <ItemGroup variant="panel">{lines}</ItemGroup>;
}

function Choice({ label, onChange, options, value }: { label: string; onChange: (id: string) => void; options: { label: string; value: string }[]; value: string }) {
  if (options.length === 0) return null;
  return (
    <FieldSet>
      <FieldLegend>{label}</FieldLegend>
      <Segmented label={label} options={options} size="control" value={value} onChange={onChange} />
    </FieldSet>
  );
}

function PairQuestion({ pair, position, space }: { pair: Pair; position: string; space: PeopleSpace }) {
  const { decideLater, join, keepApart, nameOf, sortLanguage, state, words } = space, { t } = words;
  const [a, b] = pair.people, cards = [...a.cards, ...b.cards];
  const question = useRef<HTMLDivElement>(null);
  // The answer to the pair before took its button away. Focusing a button here could answer unread.
  useEffect(() => { if (isLost(document.activeElement)) question.current?.focus(); }, []);
  const names = nameChoices(cards), birthdays = birthdayChoices(cards);
  const [chosen, setChosen] = useState<NonNullable<Person["chosen"]>>({});
  const result = personEntry(joined(a, b, { ...a.chosen, ...b.chosen, ...chosen }), sortLanguage);
  const option = (text: (stored: StoredCard) => string) => (stored: StoredCard) => ({ label: text(stored), value: stored.id });
  const right = (options: StoredCard[], id: string | undefined) => options.find(stored => stored.id === id)?.id ?? options[0]?.id ?? "";

  return (
    <div aria-label={t("twice.title")} className="grid items-start gap-4 lg:grid-cols-3" ref={question} role="group" tabIndex={-1}>
      <div className="grid gap-4 sm:grid-cols-2 lg:col-span-2">
        {pair.people.map(person => {
          const entry = personEntry(person, sortLanguage);
          return (
            <ItemPanel aria-label={nameOf(entry)} key={person.id}>
              <header className="flex items-center gap-3">
                <PersonFace entry={entry} />
                <div className="grid min-w-0 gap-0.5">
                  <h3 className="text-15 font-semibold wrap-anywhere text-foreground">{nameOf(entry)}</h3>
                  <p className="text-13 wrap-anywhere text-muted-foreground">{t("card.savedIn", { books: words.format.list(booksOf(person, state.books).map(book => book.name)) })}</p>
                </div>
              </header>
              <CardLines entry={entry} pair={pair} space={space} />
            </ItemPanel>
          );
        })}
        <Button variant="secondary" onClick={() => keepApart(pair)}>{t("twice.different")}</Button>
        <Button variant="secondary" onClick={() => decideLater(pair)}>{t("twice.later")}</Button>
      </div>
      <ItemPanel aria-label={t("twice.result")}>
        <div className="flex items-baseline justify-between gap-3 text-13 text-muted-foreground">
          <h3 className="font-semibold">{t("twice.result")}</h3>
          <span className="tabular-nums">{position}</span>
        </div>
        <header className="flex items-center gap-3">
          <PersonFace entry={result} />
          <div className="grid min-w-0 gap-0.5">
            <p className="font-display text-20 leading-tight font-bold wrap-anywhere text-foreground">{nameOf(result)}</p>
            {result.work ? <p className="text-13 wrap-anywhere text-muted-foreground">{result.work}</p> : null}
          </div>
        </header>
        <Choice label={t("twice.whichName")} options={names.map(option(stored => givenName(stored.card) ?? ""))} value={right(names, chosen.name)} onChange={name => setChosen({ ...chosen, name })} />
        <Choice label={t("twice.whichBirthday")} options={birthdays.map(option(stored => words.birthday(birthday(stored.card)!)))} value={right(birthdays, chosen.birthday)} onChange={id => setChosen({ ...chosen, birthday: id })} />
        <CardLines entry={result} space={space} />
        <p className="text-13 leading-normal text-muted-foreground">{t("twice.note")}</p>
        <Button onClick={() => join(pair, result.person.chosen)}><Link2 aria-hidden="true" />{t("twice.join")}</Button>
      </ItemPanel>
    </div>
  );
}

/** People who may be here twice, one question at a time. The result is seen before it is confirmed. */
export function PeopleTwice({ space }: { space: PeopleSpace }) {
  const { pairs, words: { t } } = space;
  const pair = pairs[0];
  if (!pair) return <Empty icon={<UsersRound />} title={t("twice.none.title")} />;
  return <PairQuestion key={pair.id} pair={pair} position={t("twice.position", { index: 1, total: pairs.length })} space={space} />;
}
