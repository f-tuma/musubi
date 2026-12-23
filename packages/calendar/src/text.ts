/** "1 member", "2 members"; `many` where the plural is not the word with an "s". */
export const counted = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
