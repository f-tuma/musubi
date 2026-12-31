import type { ContactCard } from "./contact";
import type { Meeting } from "./model";
import { workLine } from "./names";
import { emailKey } from "./reach";
import { plainText } from "./sort";

/** What a card is found by, made once per card. */
export type SearchIndex = { name: string; more: string; digits: string };

const words = (text: string) => ` ${plainText(text).replace(/[^\p{L}\p{N}@._+-]+/gu, " ").trim()}`;
const digitsOf = (text: string) => text.replace(/\D/g, "");

export function searchIndex(card: ContactCard): SearchIndex {
  const parts = card.name?.components?.map(part => part.value) ?? [];
  return {
    name: words([card.name?.full, ...parts, ...(card.nicknames ?? [])].filter(Boolean).join(" ")),
    more: words([
      workLine(card),
      ...(card.organizations ?? []).flatMap(item => [item.name ?? "", ...(item.units ?? [])]),
      ...(card.emails ?? []).map(email => emailKey(email.address)),
    ].join(" ")),
    digits: (card.phones ?? []).map(phone => digitsOf(phone.number)).join(" "),
  };
}

/** How well a query matches, 0 best, or null. Every word of the query has to be found somewhere. */
export function searchRank(index: SearchIndex, query: string): number | null {
  const asked = words(query).trim();
  if (!asked) return null;
  // A query of digits is a number, however it is spaced: "601 000".
  const number = digitsOf(query);
  if (number.length >= 3 && !/\p{L}/u.test(query)) {
    // Written with a leading zero or the country code, stored without.
    return index.digits.includes(number.replace(/^0+/, "")) ? 0 : null;
  }
  let rank = 0;
  for (const word of asked.split(" ")) {
    if (index.name.includes(` ${word}`)) continue;
    if (index.name.includes(word)) rank = Math.max(rank, 1);
    else if (index.more.includes(` ${word}`)) rank = Math.max(rank, 2);
    else if (index.more.includes(word)) rank = Math.max(rank, 3);
    else return null;
  }
  return rank;
}

/** The ones that match, best first. Those that match alike keep their order. */
export function searched<Item extends { search: SearchIndex }>(items: readonly Item[], query: string): Item[] {
  return items
    .flatMap(item => {
      const rank = searchRank(item.search, query);
      return rank === null ? [] : [{ item, rank }];
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}

/** Meetings by their title, what is ahead first, then the latest past one. */
export function searchedMeetings(meetings: readonly Meeting[], query: string, now: number): Meeting[] {
  const words = plainText(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const found = meetings.filter(meeting => {
    const title = plainText(meeting.title);
    return words.every(word => title.includes(word));
  });
  const ahead = found.filter(meeting => meeting.end.getTime() > now).sort((a, b) => a.start.getTime() - b.start.getTime());
  const past = found.filter(meeting => meeting.end.getTime() <= now).sort((a, b) => b.start.getTime() - a.start.getTime());
  return [...ahead, ...past];
}
