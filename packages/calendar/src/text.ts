/** "1 member", "2 members"; `many` where the plural is not the word with an "s". */
export const counted = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** For somebody who discards `count` changes, `asked` of which were sent: that does not take them back. */
export function mayBeSaved(asked: number, count: number) {
  if (!asked) return "";
  const which = asked < count ? `${asked} of them` : count === 1 ? "it" : "them";
  return ` The server may already have ${which}.`;
}
