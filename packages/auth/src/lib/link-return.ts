import { createHash } from "node:crypto";
import { getAuthStateVerificationIdentifier, type GenericEndpointContext } from "better-auth";
import { addOAuthServerContext, APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { generateRandomString, symmetricEncrypt } from "better-auth/crypto";
import { isAwaitingConversion, keepLinkReturn } from "@musubi/db";
import { ACCOUNT_NOT_READY } from "./unfinished-account";

// Connecting a provider account ends in the session that started it. A browser
// brings that session to the provider's return. The phone app keeps its session
// to itself and opens the provider in the system browser, so there the return
// is kept here and the app collects it with its session (see finish-link.ts).

/** The addresses the released apps come back to after connecting an account. */
const APP_RETURNS = ["musubi:///(tabs)", "musubi:///onboarding/sync"];

export const LINK_NOT_YOURS = {
  code: "link_session_required",
  message: "Connect the account from the same browser or app that is signed in to Musubi.",
};

/** What a claim opens: the provider's return as it arrived, and the state it used up. */
export type KeptReturn = { provider: string; query: Record<string, string>; stateCookie: string; started: string };
/** How long the app has to collect a return: it does so right after its browser closes. */
export const LINK_RETURN_SECONDS = 5 * 60;
export const CLAIM_COOKIE = "link_return";
export const STATE_COOKIE = "state";
export const hashClaim = (claim: string) => createHash("sha256").update(claim).digest("hex");

/** Requests with which an app collects its return: they are finished or refused, never kept again. */
export const collecting = new WeakSet<Request>();

type StartedLink = { link?: { userId: string }; serverContext?: Record<string, unknown> };
type StartedState = StartedLink & { callbackURL: string; errorURL?: string };

async function findState(ctx: GenericEndpointContext, state: string) {
  const row = await ctx.context.internalAdapter.findVerificationValue(getAuthStateVerificationIdentifier(state));
  if (!row || new Date(row.expiresAt) <= new Date()) return null;
  return JSON.parse(row.value) as StartedState;
}

const readSession = (ctx: GenericEndpointContext) => getSessionFromCtx(ctx, { disableRefresh: true });

/**
 * Whether this is the very session that started the connection. Another session
 * of the same user does not count: a browser can hold one without its person
 * knowing whose it is. A renewed session keeps its id.
 */
export const hasStarted = (current: { session: { id: string; userId: string } } | null, { link, serverContext }: StartedLink) =>
  current != null && current.session.userId === link?.userId && current.session.id === serverContext?.linkSessionId;

export const isStartingSession = async (ctx: GenericEndpointContext, started: StartedLink) => hasStarted(await readSession(ctx), started);

export const guardLinkReturn = createAuthMiddleware(async (ctx) => {
  if (ctx.path === "/link-social") return addOAuthServerContext({ linkSessionId: (await readSession(ctx))?.session.id });
  if (ctx.path === "/expo-authorization-proxy") return refuseOtherThanLink(ctx);
  if (ctx.path !== "/callback/:id" || ctx.request?.method !== "GET" || collecting.has(ctx.request)) return;
  const query = ctx.query as Record<string, string> | undefined;
  // Without a code nothing can be connected; Better Auth answers those itself.
  const provider = ctx.params?.id;
  if (!provider || !query?.state || !query.code || query.error) return;
  const started = await findState(ctx, query.state);
  if (!started?.link) return;
  const { userId } = started.link;
  const refuse = (code: string) => {
    const landing = new URL(started.errorURL ?? `${ctx.context.baseURL}/error`, ctx.context.baseURL);
    landing.searchParams.set("error", code);
    return ctx.redirect(landing.toString());
  };
  const waits = await isAwaitingConversion(userId);
  if (!waits && await isStartingSession(ctx, started)) return;
  // The address stays in this browser's history with a code that was not used.
  // Without its state nobody can finish the connection from there.
  const spent = await ctx.context.internalAdapter.consumeVerificationValue(getAuthStateVerificationIdentifier(query.state));
  if (waits) throw refuse(ACCOUNT_NOT_READY.code);

  // Only a fixed address of the app may learn the claim, whatever the state says.
  const appReturn = APP_RETURNS.find((address) => address === started.callbackURL);
  const stateCookie = ctx.context.createAuthCookie(STATE_COOKIE).name;
  if (!spent || !appReturn || await ctx.getSignedCookie(stateCookie, ctx.context.secret) !== query.state) throw refuse(LINK_NOT_YOURS.code);
  const claim = generateRandomString(43);
  const kept: KeptReturn = { provider, query, stateCookie: ctx.getCookie(stateCookie)!, started: spent.value };
  const stored = await keepLinkReturn(userId, {
    claimHash: hashClaim(claim),
    sealed: await symmetricEncrypt({ key: claim, data: JSON.stringify(kept) }),
    seconds: LINK_RETURN_SECONDS,
  });
  if (!stored) throw refuse(LINK_NOT_YOURS.code);
  const landing = new URL(appReturn);
  // The released apps store the cookies in this parameter and send them with every request.
  landing.searchParams.set("cookie", `${ctx.context.createAuthCookie(CLAIM_COOKIE).name}=${claim}; Max-Age=${LINK_RETURN_SECONDS}; Path=/`);
  throw ctx.redirect(landing.toString());
});

/**
 * The proxy gives a browser the state cookie of a flow that began elsewhere.
 * The apps need that for connecting an account only: they sign in with the
 * provider's own dialog. A sign-in must end in the browser that began it.
 */
async function refuseOtherThanLink(ctx: GenericEndpointContext) {
  const address = ctx.query?.authorizationURL;
  const state = typeof address === "string" && URL.canParse(address) ? new URL(address).searchParams.get("state") : null;
  if (ctx.query?.oauthState || !state || !(await findState(ctx, state))?.link) {
    throw new APIError("BAD_REQUEST", { message: "This link is no longer valid. Start again in the app." });
  }
}
