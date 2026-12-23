import { z } from "zod";

/**
 * The first sign-in that confirms an account's address ends every way in from
 * before it. The server tells the app that signed in what ended, in the answer
 * or in the query of the address the browser returns to: `password` with any
 * other sign-ins, or `other` when the account had no password.
 */
export const signInsEndedSchema = z.object({ signInsEnded: z.enum(["password", "other"]).optional().catch(undefined) });
export type SignInsEnded = NonNullable<z.infer<typeof signInsEndedSchema>["signInsEnded"]>;

const TITLES: Record<SignInsEnded, string> = {
  password: "Your passphrase was removed",
  other: "Your other sign-ins ended",
};

/** What to tell the person; null when nothing ended, as from an older server. */
export function signInsEndedNotice(answer: unknown) {
  const ended = signInsEndedSchema.safeParse(answer).data?.signInsEnded;
  return ended ? { title: TITLES[ended], message: "This sign-in confirmed your address and ended the others. Use it on your other devices too." } : null;
}
