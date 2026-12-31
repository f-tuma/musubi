/** Names the changes a discard drops, in the same words for events and tasks. */
export function discardDropsDetail(names: string[]) {
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
  return `Discard drops your ${list} changes`;
}
