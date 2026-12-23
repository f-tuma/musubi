import { counted } from "@musubi/calendar/text";

export function changeCount(count: number) {
  return counted(count, "change");
}

/** A request that was open when the session ended may have been saved. */
export function unsavedNews(count: number, cause: string) {
  return `${cause} ${changeCount(count)} may not have been saved.`;
}
