import { mailURL, mainEmail, type Group } from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import { Mail } from "lucide-react";
import { Button } from "~/components/ui/button";
import { ItemPanel } from "~/components/ui/item";

const NAMES_SHOWN = 3;

/** What can be done with a whole group. Its members change only where it is saved. */
export function GroupCard({ group, space }: { group: Group; space: PeopleSpace }) {
  const { heading, nameOf, shown, state, words: { format, t } } = space;
  const addresses = shown.flatMap(entry => mainEmail(entry.card)?.address ?? []);
  const without = shown.filter(entry => !mainEmail(entry.card));
  const names = without.slice(0, NAMES_SHOWN).map(nameOf);
  return (
    <ItemPanel aria-label={heading}>
      <header className="grid gap-1">
        <h2 className="font-display text-24 leading-tight font-bold wrap-anywhere text-foreground lg:text-28">{heading}</h2>
        <p className="text-14 text-muted-foreground">
          {t("group.savedIn", { count: shown.length, book: state.books.find(book => book.id === group.bookID)?.name ?? "" })}
        </p>
      </header>
      {addresses.length > 0 ? (
        <Button asChild className="justify-self-start" variant="secondary"><a href={mailURL(addresses)}><Mail aria-hidden="true" />{t("group.writeAll")}</a></Button>
      ) : null}
      {without.length > 0 ? (
        <p className="text-13 leading-normal wrap-anywhere text-muted-foreground">
          {t(without.length > NAMES_SHOWN ? "group.noEmailMore" : "group.noEmail", { count: without.length, names: format.list(names) })}
        </p>
      ) : null}
    </ItemPanel>
  );
}
