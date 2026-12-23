import { z } from "zod";

/**
 * The first sign-in that confirms an account's address ends every way in from
 * before it. The server tells whoever signed in what ended: `password` with any
 * other sign-ins, or `other` when the account had no password. An app reads it
 * in the answer, a browser in a cookie: anybody can write an address, so nothing
 * in one may say it.
 */
const signInsEndedSchema = z.enum(["password", "other"]);
export type SignInsEnded = z.infer<typeof signInsEndedSchema>;

const TITLES: Record<SignInsEnded, string> = {
  password: "Your passphrase was removed",
  other: "Your other sign-ins ended",
};

/** What to tell the person; null when nothing ended, as from an older server. */
export function signInsEndedNotice(answer: unknown) {
  const ended = z.object({ signInsEnded: signInsEndedSchema }).safeParse(answer).data?.signInsEnded;
  return ended ? { title: TITLES[ended], message: "This sign-in confirmed your address and ended the others. Use it on your other devices too." } : null;
}

/** The cookie names the account, so nobody else who signs in to the browser is told. */
export const SIGN_INS_ENDED_COOKIE = "signInsEnded";
export const signInsEndedCookieValue = (ended: SignInsEnded, userId: string) => `${ended}.${userId}`;

/** The notice in a cookie's value for the signed-in user, if it is for them. */
export function signInsEndedCookieNotice(value: string | null, userId: string | undefined) {
  const [signInsEnded, ...owner] = value?.split(".") ?? [];
  return userId && owner.join(".") === userId ? signInsEndedNotice({ signInsEnded }) : null;
}
