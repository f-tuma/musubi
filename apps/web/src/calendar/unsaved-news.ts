import { counted } from "@musubi/calendar/text";

export function changeCount(count: number) {
  return counted(count, "change");
}

export type UnsavedTitle = Readonly<{ maybeSaved: boolean; title: string }>;

function named(label: string, titles: readonly string[]) {
  if (titles.length === 0) return [];
  const first = titles.slice(0, 3).map((title) => `“${title}”`);
  const more = titles.length - first.length;
  return [`${label}: ${new Intl.ListFormat("en-GB").format(more ? [...first, `${more} more`] : first)}.`];
}

/** Names what is not saved, on a screen that cannot show it, apart from what may be. */
export function unsavedTitles(changes: readonly UnsavedTitle[]) {
  const titles = (maybeSaved: boolean) => changes.filter((change) => change.maybeSaved === maybeSaved).map(({ title }) => title);
  return [...named("Not saved yet", titles(false)), ...named("Not confirmed", titles(true))].join(" ");
}

/** A request that was open when the session ended may have been saved. */
export function unsavedNews(count: number, cause: string) {
  return `${cause} ${changeCount(count)} may not have been saved.`;
}
