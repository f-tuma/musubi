import { counted } from "@musubi/calendar/text";

export function changeCount(count: number) {
  return counted(count, "change");
}

/** Names what is not saved, on a screen that cannot show it. */
export function unsavedTitles(titles: readonly string[]) {
  const named = titles.slice(0, 3).map((title) => `“${title}”`);
  const more = titles.length - named.length;
  return `Not saved yet: ${new Intl.ListFormat("en-GB").format(more ? [...named, `${more} more`] : named)}.`;
}

/** A request that was open when the session ended may have been saved. */
export function unsavedNews(count: number, cause: string) {
  return `${cause} ${changeCount(count)} may not have been saved.`;
}
