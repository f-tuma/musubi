import type { BetterAuthOptions, GenericEndpointContext } from "better-auth";
import { APIError, createAuthMiddleware, getOAuthState, getSessionFromCtx, isAPIError } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { verifyJWT } from "better-auth/crypto";
import { deletePushSubscriptionsWithoutSession, forgetSecondSignUpMail, getDatabaseTime, getRecentAddressProof, isAwaitingConversion, keepPushSubscriptionsOfExpiredSession, noteSecondSignUp, proveUserAddress } from "@musubi/db";
import { getUnconfirmedAccountHtml, sendEmail } from "@musubi/emails";
import { SIGN_INS_ENDED_COOKIE, signInsEndedCookieValue, type SignInsEnded } from "@musubi/types";
import { isStartingSession, LINK_NOT_YOURS } from "./link-return";
import { ACCOUNT_NOT_READY, refuseUnfinished } from "./unfinished-account";
import { addressProofObserver } from "./address-proof-observer";
import { accountDeletionObserver } from "./provider-access-observer";
import { VERIFIED_LANDING } from "./verified_landing";

/** How long every emailed confirmation link stays valid. */
export const EMAIL_LINK_SECONDS = 60 * 60;
/** How far the clocks of two API instances may differ before a link's date misleads. */
const CLOCK_MARGIN_MS = 60_000;

// One answer whether the address has an account here, has an unconfirmed one or
// has none, so a refusal does not tell which addresses are registered.
const NOT_LINKED = {
  code: "account_not_linked",
  message: "Sign in or sign up another way, then connect this account in settings.",
};

const SIGN_IN_AGAIN = {
  code: "SIGN_IN_AGAIN",
  message: "This account's address was just confirmed. Sign in again in a minute.",
};

type UserOptions = NonNullable<BetterAuthOptions["user"]>;
type DatabaseHooks = NonNullable<BetterAuthOptions["databaseHooks"]>;
type UpdateUserHook = NonNullable<NonNullable<NonNullable<DatabaseHooks["user"]>["update"]>["before"]>;
type AccountHooks = NonNullable<DatabaseHooks["account"]>;
type CreatedSessionHook = NonNullable<NonNullable<NonNullable<DatabaseHooks["session"]>["create"]>["after"]>;
type SpentHook = NonNullable<NonNullable<NonNullable<DatabaseHooks["verification"]>["delete"]>["after"]>;
type HookContext = GenericEndpointContext | null | undefined;

const SIGN_IN_BY_CODE = "/sign-in/email-otp";
// Requests that write a session after proving the mailbox themselves.
const PROVES_MAILBOX = new Set(["/verify-email", SIGN_IN_BY_CODE, "/email-otp/verify-email"]);
const SIGNS_IN_BY_PROVIDER = new Set(["/callback/:id", "/sign-in/social"]);
const RESET_BY_LINK = "/reset-password";
const RESET_BY_CODE = "/email-otp/reset-password";
const CHANGE_PASSWORD = "/change-password";
const ENDS_OTHER_SESSIONS = new Set(["/revoke-sessions", "/revoke-other-sessions", CHANGE_PASSWORD, RESET_BY_LINK, RESET_BY_CODE]);
// Requests that use up what was mailed before they reach the account.
const SPENDS_MAIL = new Set([RESET_BY_LINK, RESET_BY_CODE, SIGN_IN_BY_CODE, "/email-otp/verify-email"]);

/** What the steps of one request have to know from each other, by request. */
type RequestNotes = {
  /** When it began, in database time. */
  at: Date;
  /** Whose password its reset link sets. */
  resetUserId?: string;
  /** Its proof of the address ended the account's password. */
  passwordEnded?: boolean;
  /** Whose address its link confirmed, and the session the link was opened with. */
  confirmedUserId?: string;
  openedWith?: { userId: string; token: string };
  /** The emailed code or reset token it used up. */
  spent?: { identifier: string; value: string; expiresAt: Date };
  /** The provider account it signs in with. */
  signInAccount?: { id: string; userId: string };
  /** It proved the address itself, so its own session is newer than the proof. */
  proved?: boolean;
  /** What its proof by a provider ended, for the app that signs in to tell. A browser is told by a cookie. */
  signInsEnded?: SignInsEnded;
};
const begun = new WeakMap<Request, RequestNotes>();

/**
 * A provider account reaches a local user in three ways: the signed-in user
 * connects it (linkSocial), a sign-in matches a user by address, or a sign-in
 * creates one. The last two rest on the address alone, so the provider must have
 * verified it. The OAuth state carries `link` only for linkSocial, and clients
 * cannot set it. Whoever comes back from the provider must bring the session that
 * started it: the state alone shows neither whose provider account this is nor
 * who chose to connect it.
 */
export const validateProviderUser: NonNullable<UserOptions["validateUserInfo"]> = async ({ user, source }, ctx) => {
  if (source.method !== "oauth") return;
  let allowed = source.action === "sign-in" || user.emailVerified === true;
  const started = source.action === "link-account" ? await getOAuthState() : null;
  if (started?.link) {
    allowed = started.link.userId === user.id && ctx != null && await isStartingSession(ctx, started);
    if (!allowed) return { error: LINK_NOT_YOURS.code, errorDescription: LINK_NOT_YOURS.message };
  }
  if (!allowed) return { error: NOT_LINKED.code, errorDescription: NOT_LINKED.message };
  // Only somebody who would get in learns that the account waits. Nothing of it
  // has been written yet.
  if (source.action !== "create-user" && user.id && await isAwaitingConversion(user.id)) {
    return { error: ACCOUNT_NOT_READY.code, errorDescription: ACCOUNT_NOT_READY.message };
  }
};

/** What Better Auth's own answer leaves out or says differently. */
export const finishRequest = createAuthMiddleware(async (ctx) => {
  const { returned, responseHeaders } = ctx.context;
  if (ctx.path === "/sign-up/email") {
    await rememberSignUp(ctx, returned);
    return noticeSecondSignUp(ctx, returned);
  }
  if (ctx.path === "/verify-email") await signInWhereSignedUp(ctx);
  // Without another session to end, no removal has done this.
  if (ctx.path === "/revoke-other-sessions" && !isAPIError(returned) && ctx.context.session)
    await deletePushSubscriptionsWithoutSession(ctx.context.session.user.id);
  const signInsEnded = ctx.request && begun.get(ctx.request)?.signInsEnded;
  if (!isAPIError(returned)) return signInsEnded ? ctx.json({ ...(returned as object), signInsEnded }) : undefined;
  const spent = ctx.request && begun.get(ctx.request)?.spent;
  if (spent && returned.body?.code === ACCOUNT_NOT_READY.code) await giveBack(ctx, spent);
  // A thrown error replaces the body and the address but keeps the first answer's
  // status; a returned response replaces all of it.
  const location = responseHeaders?.get("location");
  if (ctx.path === "/verify-email" && location && ctx.request && begun.get(ctx.request)?.passwordEnded) {
    // Only this server's own page can explain it; a client's address is kept as it is.
    if (new URL(location, ctx.context.baseURL).pathname === VERIFIED_LANDING) throw ctx.redirect(withQuery(location, "password=ended"));
    return;
  }
  // A browser that was sent here would show the JSON of a refusal as the page. It
  // goes where a refused sign-in or link goes, with the same code.
  const code = returned.body?.code;
  if (ctx.path === "/callback/:id" && code === SIGN_IN_AGAIN.code) {
    const errorURL = (await getOAuthState())?.errorURL ?? `${ctx.context.baseURL}/error`;
    return new Response(null, { status: 302, headers: { location: withQuery(errorURL, `error=${code}`) } });
  }
  if (ctx.path === "/verify-email" && code === ACCOUNT_NOT_READY.code && ctx.query?.callbackURL) {
    return new Response(null, { status: 302, headers: { location: withQuery(ctx.query.callbackURL, `error=${code}`) } });
  }
  // validateProviderUser can only name the refusal; its status is always 403.
  if (ctx.path === "/sign-in/social" && code === ACCOUNT_NOT_READY.code) return Response.json(ACCOUNT_NOT_READY, { status: 423 });
  // For an unconfirmed local account the status, the body and the landing
  // address are made the same as for the rest.
  if (ctx.path === "/sign-in/social" && returned.body?.code === "OAUTH_LINK_ERROR" && returned.body.message === "account not linked") {
    return Response.json(NOT_LINKED, { status: 403 });
  }
  const landing = ctx.path === "/callback/:id" ? location : null;
  if (landing && [NOT_LINKED, ACCOUNT_NOT_READY, LINK_NOT_YOURS, SIGN_IN_AGAIN].some((refusal) => landing.includes(`error=${refusal.code}&error_description=`))) {
    throw ctx.redirect(landing.replace(/&error_description=[^&#]*/, ""));
  }
});

const withQuery = (url: string, query: string) => `${url}${url.includes("?") ? "&" : "?"}${query}`;

/** Notes the emailed code or reset token that a request uses up: the first row it removes. */
export const noteSpent: SpentHook = async ({ identifier, value, expiresAt }, ctx) => {
  const notes = ctx?.request && begun.get(ctx.request);
  if (notes && SPENDS_MAIL.has(ctx.path)) notes.spent ??= { identifier, value, expiresAt };
};

/**
 * The person is told to try again in a few minutes, so the same link or code has
 * to work then. It keeps its end and its count of wrong attempts, and gives way
 * to a newer one.
 */
async function giveBack({ context: { internalAdapter } }: GenericEndpointContext, spent: NonNullable<RequestNotes["spent"]>) {
  if (!await internalAdapter.findVerificationValue(spent.identifier)) await internalAdapter.createVerificationValue(spent);
}

/**
 * Notes when a request began and what its own proof takes away: whose password a
 * reset link sets, and the session a confirmation link was opened with.
 */
export const noteRequestStart = createAuthMiddleware(async (ctx) => {
  // Reading a session is by far the most frequent request and never creates one.
  if (!ctx.request || begun.has(ctx.request) || ctx.path === "/get-session") return;
  const start: RequestNotes = { at: await getDatabaseTime() };
  begun.set(ctx.request, start);
  if (ctx.path === "/verify-email") start.openedWith = (await getSessionFromCtx(ctx, { disableRefresh: true }))?.session;
  if (ctx.path !== RESET_BY_LINK) return;
  const token = ctx.body?.token || ctx.query?.token;
  if (token) start.resetUserId = (await ctx.context.internalAdapter.findVerificationValue(`reset-password:${token}`))?.value;
});

/**
 * Refuses what a request wrote if the address was proved after the request
 * began: it may rest on a provider account, password or session that the proof
 * took away. The row is written first because its reference to the user waits
 * for a proof in progress, so the proof is always visible here.
 */
async function refuseIfProvedMeanwhile(userId: string, ctx: HookContext, undo: (ctx: GenericEndpointContext) => Promise<void>) {
  const start = ctx?.request && begun.get(ctx.request);
  if (!ctx || !start || start.proved || PROVES_MAILBOX.has(ctx.path)) return;
  const proof = await getRecentAddressProof(userId);
  if (!proof || proof.at < start.at) return;
  await undo(ctx);
  throw new APIError("UNAUTHORIZED", SIGN_IN_AGAIN);
}

export const guardNewSession: CreatedSessionHook = (session, ctx) =>
  refuseIfProvedMeanwhile(session.userId, ctx, ({ context }) => context.internalAdapter.deleteSession(session.token));

/**
 * A reset proves the address just before the new password is stored, so there is
 * no moment, and no failure, that leaves the new password on an account still
 * open to its previous user.
 */
async function proveBeforeReset(ctx: HookContext, password: unknown) {
  if (!ctx || !password || (ctx.path !== RESET_BY_LINK && ctx.path !== RESET_BY_CODE)) return;
  const userId = ctx.path === RESET_BY_CODE
    ? (await ctx.context.internalAdapter.findUserByEmail(ctx.body.email))?.user.id
    : ctx.request && begun.get(ctx.request)?.resetUserId;
  if (!userId) throw new APIError("INTERNAL_SERVER_ERROR", { message: "The password was not changed. Request a new reset." });
  refuseUnfinished(await isAwaitingConversion(userId));
  await proveAndWithdraw(userId, { clearPassword: true });
  await deletePushSubscriptionsWithoutSession(userId);
}

/**
 * Better Auth has checked the current password at this point. A change that keeps
 * the other sessions still ends the reminders that no valid session stands behind.
 */
async function beforeNewPassword(ctx: HookContext, password: unknown) {
  await proveBeforeReset(ctx, password);
  if (!ctx || !password || ctx.path !== CHANGE_PASSWORD) return;
  const current = await getSessionFromCtx(ctx, { disableRefresh: true });
  if (current) await deletePushSubscriptionsWithoutSession(current.user.id);
}

/**
 * Proves the address and, for the provider accounts the proof deleted, has
 * Musubi's access withdrawn at the provider: whoever connected them may not be
 * the mailbox's holder, and Musubi must not keep a grant it no longer shows.
 * The withdrawal starts after the proof has committed and is not waited for.
 */
async function proveAndWithdraw(userId: string, options?: { clearPassword: boolean; keepAccountId?: string }) {
  const result = await proveUserAddress(userId, EMAIL_LINK_SECONDS, options);
  if (result.removedAccounts.length) accountDeletionObserver()?.removed(result.removedAccounts);
  if (result.proved) addressProofObserver()?.(userId);
  return result;
}

/**
 * An unfinished account is refused at the first removal, before anything of it
 * is gone. Signing out ends one session and is always possible.
 */
export async function guardRemoval({ userId }: { userId: string }, ctx: HookContext) {
  if (ctx?.path !== "/sign-out") refuseUnfinished(await isAwaitingConversion(userId));
}

/**
 * Better Auth also deletes an expired session when it is next read, and its
 * reminders go on. A sign-out with one is still a sign-out and ends them.
 * A request that ends the other sessions also ends what no valid session stands
 * behind. It goes before the first removal, so if it fails, the sessions and the
 * password are as they were. That holds for this step only: the adapter has no
 * transaction, so a failure after it leaves the sessions ended and the password
 * unchanged.
 */
export async function guardSessionRemoval(session: { id: string; userId: string; expiresAt: Date }, ctx: HookContext) {
  await guardRemoval(session, ctx);
  if (ctx && ENDS_OTHER_SESSIONS.has(ctx.path)) await deletePushSubscriptionsWithoutSession(session.userId);
  if (session.expiresAt <= new Date() && ctx?.path !== "/sign-out") await keepPushSubscriptionsOfExpiredSession(session.id);
}

/**
 * A sign-in by emailed code removes the accounts of an unconfirmed user one by
 * one before it confirms the address. The proof goes before the first of them,
 * so it finds the provider accounts and withdraws their grants. The password
 * ends with it, as it does at the end of such a sign-in: a failure in between
 * must not leave it on a confirmed account.
 */
async function guardAccountRemoval(account: { userId: string }, ctx: HookContext) {
  await guardRemoval(account, ctx);
  if (ctx?.path === SIGN_IN_BY_CODE) await proveAndWithdraw(account.userId, { clearPassword: true });
}

export const guardAccounts = {
  create: {
    before: (account, ctx) => proveBeforeReset(ctx, account.password),
    after: async (account, ctx) => {
      if (account.providerId === "credential") return;
      await refuseIfProvedMeanwhile(account.userId, ctx, async ({ context }) => {
        await context.internalAdapter.deleteAccount(account.id);
        // The provider has just issued this grant to an account that is being
        // refused; Musubi gives it back rather than leave it behind.
        accountDeletionObserver()?.removed([account]);
      });
    },
  },
  update: { before: (changes, ctx) => beforeNewPassword(ctx, changes.password) },
  delete: { before: guardAccountRemoval },
} satisfies AccountHooks;

/**
 * Somebody signed up with an address that an unconfirmed account already uses.
 * Where the screen answers as for a new address, only the mailbox learns of it.
 * The same password again is the same person trying twice and ends nothing.
 */
async function noticeSecondSignUp(ctx: GenericEndpointContext, returned: unknown) {
  const refused = isAPIError(returned);
  if (refused && returned.body?.code !== "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL") return;
  const { internalAdapter, logger, password } = ctx.context;
  const found = await internalAdapter.findUserByEmail(ctx.body.email, { includeAccounts: true });
  // A new account is answered with its own id, an existing one with a made-up id.
  if (!found || found.user.emailVerified || (!refused && (returned as { user: { id: string } }).user.id === found.user.id)) return;
  const hash = found.accounts.find((account) => account.providerId === "credential")?.password;
  const otherPassword = !hash || !await password.verify({ hash, password: ctx.body.password });
  const email = await noteSecondSignUp(found.user.id, { otherPassword, mail: !refused });
  if (!email) return;
  try {
    await sendEmail(email, "Your address already has a Musubi account", getUnconfirmedAccountHtml());
  } catch (error) {
    // Answered as a new sign-up whose confirmation could not be sent; the next attempt mails again.
    logger.error("Failed to tell a mailbox about its unconfirmed account", error);
    await forgetSecondSignUpMail(email);
  }
}

/** The person holds the mailbox: they followed its link, or used its code. */
export async function addressProved(user: { id: string }, request?: Request) {
  refuseUnfinished(await isAwaitingConversion(user.id));
  const { passwordEnded } = await proveAndWithdraw(user.id);
  const notes = request && begun.get(request);
  if (notes) notes.passwordEnded = passwordEnded;
}

/** Notes whose address a followed link has confirmed. */
export async function addressConfirmed(user: { id: string }, request?: Request) {
  const notes = request && begun.get(request);
  if (notes) notes.confirmedUserId = user.id;
}

const signedUpCookie = (ctx: GenericEndpointContext) => ctx.context.createAuthCookie("signed_up", { maxAge: EMAIL_LINK_SECONDS });

/** Marks the browser that signed up without a session while the account waits for its link. */
async function rememberSignUp(ctx: GenericEndpointContext, returned: unknown) {
  if (isAPIError(returned)) return;
  const { token, user } = returned as { token: string | null; user: { id: string } };
  if (token) return;
  // An address that already has an account is answered with a made-up id, which
  // no link confirms, so the cookie tells the two apart no more than the answer.
  const { name, attributes } = signedUpCookie(ctx);
  await ctx.setSignedCookie(name, user.id, ctx.context.secret, attributes);
}

/**
 * The link signs in only the browser that signed up, or that was signed in to
 * the account until the proof ended its sessions. Whoever else opens it may have
 * been sent it by the account's maker, and would go on in an account that is not
 * theirs. A session that still works is never replaced.
 */
async function signInWhereSignedUp(ctx: GenericEndpointContext) {
  const { confirmedUserId: userId, openedWith } = (ctx.request && begun.get(ctx.request)) ?? {};
  if (!userId) return;
  const { name, attributes } = signedUpCookie(ctx);
  const signedUpHere = await ctx.getSignedCookie(name, ctx.context.secret) === userId;
  if (signedUpHere) ctx.setCookie(name, "", { ...attributes, maxAge: 0 });
  if (!signedUpHere && openedWith?.userId !== userId) return;
  if (openedWith && await ctx.context.internalAdapter.findSession(openedWith.token)) return;
  const user = await ctx.context.internalAdapter.findUserById(userId);
  if (!user) return;
  await setSessionCookie(ctx, { session: await ctx.context.internalAdapter.createSession(userId), user });
}

/** Notes the provider account of a sign-in: Better Auth stores its new tokens before anything else. */
export function noteProviderAccount({ id, userId }: { id: string; userId: string }, ctx: HookContext) {
  const notes = ctx?.request && begun.get(ctx.request);
  if (notes && SIGNS_IN_BY_PROVIDER.has(ctx.path)) notes.signInAccount = { id, userId };
}

/** How long a browser may take from the provider's return to the page that tells. */
const NOTICE_SECONDS = 5 * 60;

/**
 * The provider has verified that the person who signs in holds the address of an
 * unconfirmed account. Only the provider account they used is known to be
 * theirs, whoever connected it: it stays, with its grant, and everything else
 * ends. The password too, because nothing shows who chose it.
 */
async function proveByProvider(ctx: GenericEndpointContext) {
  const notes = ctx.request && begun.get(ctx.request);
  const used = notes?.signInAccount;
  const result = used && await proveAndWithdraw(used.userId, { clearPassword: true, keepAccountId: used.id });
  // Another proof came first and may have taken this provider account away.
  if (!notes || !used || !result?.proved) throw new APIError("UNAUTHORIZED", SIGN_IN_AGAIN);
  notes.proved = true;
  if (result.passwordEnded) notes.signInsEnded = "password";
  else if (result.sessionsEnded || result.removedAccounts.length) notes.signInsEnded = "other";
  if (ctx.path === "/callback/:id" && notes.signInsEnded) {
    const { attributes } = ctx.context.createAuthCookie(SIGN_INS_ENDED_COOKIE);
    // The page that the browser lands on reads it and removes it.
    ctx.setCookie(SIGN_INS_ENDED_COOKIE, signInsEndedCookieValue(notes.signInsEnded, used.userId), { ...attributes, httpOnly: false, maxAge: NOTICE_SECONDS });
  }
}

/**
 * Three changes of a user that no other option reports before they are stored: a
 * sign-in through a provider can prove the address, a sign-in by emailed code
 * proves it, also of a user without any account to remove (guardAccountRemoval),
 * and a link requested before the
 * proof must not move the account to an address chosen by its previous user.
 */
export const guardUserUpdate: UpdateUserHook = async (changes, ctx) => {
  if (!ctx) return;
  if (SIGNS_IN_BY_PROVIDER.has(ctx.path) && changes.emailVerified === true) await proveByProvider(ctx);
  if (ctx.path === SIGN_IN_BY_CODE && changes.emailVerified === true) {
    const found = await ctx.context.internalAdapter.findUserByEmail(ctx.body.email);
    if (found) await addressProved(found.user);
  }
  if (ctx.path === "/verify-email" && changes.email) {
    const link = await verifyJWT<{ userId: string; iat: number }>(ctx.query?.token, ctx.context.secret);
    const proof = link && await getRecentAddressProof(link.userId);
    // The link is dated by the clock of the instance that sent it and the proof by
    // the database's, so their ages are compared, with a margin for that clock. A
    // change asked for within the margin after the proof has to be asked for again.
    if (!link || (proof && Date.now() - link.iat * 1000 >= proof.ageMs - CLOCK_MARGIN_MS)) {
      if (ctx.query?.callbackURL) {
        const landing = new URL(ctx.query.callbackURL, ctx.context.baseURL);
        landing.searchParams.set("error", "INVALID_TOKEN");
        throw ctx.redirect(landing.toString());
      }
      throw new APIError("UNAUTHORIZED", { code: "INVALID_TOKEN", message: "This link is no longer valid. Request the change again." });
    }
  }
};
