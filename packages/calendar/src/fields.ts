/** What `@musubi/optimistic` compares. Declared here too, so that the API, which
 * needs only the calendar rules, does not have to carry the queue. */
export type Fields = Readonly<Record<string, unknown>>;
export type Document = Readonly<{ fields: Fields | null; rev: number }>;
