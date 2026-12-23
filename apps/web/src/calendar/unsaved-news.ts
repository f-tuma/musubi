export function changeCount(count: number) {
  return count === 1 ? "1 change" : `${count} changes`;
}

/** A request that was open when the session ended may have been saved. */
export function unsavedNews(count: number, cause: string) {
  return `${cause} ${changeCount(count)} may not have been saved.`;
}
