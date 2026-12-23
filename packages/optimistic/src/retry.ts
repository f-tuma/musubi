const SHORTEST_MS = 2_000;
/** The longest pause without a word from the server. */
export const LONGEST_MS = 300_000;

/**
 * How long a waiting change rests before it is sent again without the person
 * asking: at least 2 s after the first failure, twice as long after each one
 * more, never over 5 min. `random` (0 to 1) spreads devices that failed together.
 */
export function retryDelay(failures: number, random: number) {
  return Math.min(SHORTEST_MS * 2 ** (failures - 1), LONGEST_MS / 2) * (1 + random);
}
