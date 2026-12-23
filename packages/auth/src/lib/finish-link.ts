import { getAuthStateVerificationIdentifier } from "better-auth";
import { parseCookies, setRequestCookie } from "better-auth/cookies";
import { symmetricDecrypt } from "better-auth/crypto";
import { takeLinkReturn } from "@musubi/db";
import { BadRequestError } from "@musubi/types";
import { auth } from "./auth";
import { CLAIM_COOKIE, collecting, hashClaim, hasStarted, LINK_RETURN_SECONDS, STATE_COOKIE, type KeptReturn } from "./link-return";

const NOT_CONNECTED = "The account was not connected. Try connecting it again.";
const REASONS: Record<string, string> = {
  account_already_linked_to_different_user: "This account is already connected to another Musubi account.",
};

/**
 * Finishes the connection whose return the app was given to collect, in the
 * app's own session. Does nothing for a request without a claim or with one
 * that was already used. Answers with the `Set-Cookie` value that makes the app
 * forget the claim, and throws when the account was not connected. A claim that
 * this session may not use is an error only when the request is `connecting` an
 * account; any other request forgets it, and it stays for whoever may use it.
 */
export async function finishLink(requestHeaders: Headers, userId: string, { connecting }: { connecting: boolean }): Promise<string | null> {
  const { baseURL, createAuthCookie, internalAdapter } = await auth.$context;
  const claimCookie = createAuthCookie(CLAIM_COOKIE).name;
  const claim = parseCookies(requestHeaders.get("cookie") ?? "").get(claimCookie);
  if (!claim) return null;
  const open = async (sealed: string) => JSON.parse(await symmetricDecrypt({ key: claim, data: sealed })) as KeptReturn;
  // Asked in a way that knows bearer tokens too.
  const session = await auth.api.getSession({ headers: requestHeaders });
  const taken = await takeLinkReturn(userId, hashClaim(claim), async (sealed) => hasStarted(session, JSON.parse((await open(sealed)).started)));
  if (!taken && connecting) throw new BadRequestError(NOT_CONNECTED);
  if (taken && taken !== "used") {
    const kept = await open(taken.sealed);
    const started = JSON.parse(kept.started);
    // The state was used up when the return was kept. It comes back for this one
    // request, which uses it up again, and for as long as the app was given.
    const expiresAt = new Date(Date.now() + LINK_RETURN_SECONDS * 1000);
    await internalAdapter.createVerificationValue({
      identifier: getAuthStateVerificationIdentifier(kept.query.state),
      value: JSON.stringify({ ...started, expiresAt: expiresAt.getTime() }),
      expiresAt,
    });
    const headers = new Headers(requestHeaders);
    // They describe the body of the app's request, which this one does not have.
    for (const name of ["content-length", "content-type", "transfer-encoding"]) headers.delete(name);
    setRequestCookie(headers, createAuthCookie(STATE_COOKIE).name, kept.stateCookie);
    const request = new Request(`${baseURL}/callback/${kept.provider}?${new URLSearchParams(kept.query)}`, { headers });
    collecting.add(request);
    const location = (await auth.handler(request)).headers.get("location");
    const error = location ? new URL(location, baseURL).searchParams.get("error") : "no_answer";
    if (error !== null) throw new BadRequestError(REASONS[error] ?? NOT_CONNECTED);
  }
  return `${claimCookie}=; Max-Age=0; Path=/`;
}
