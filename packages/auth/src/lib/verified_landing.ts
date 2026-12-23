/** The page of this API that says an address is confirmed. */
export const VERIFIED_LANDING = "/email-verified";

/**
 * Where the browser goes after the verification link is followed.
 *
 * Better Auth defaults the callback to "/", which on a full-stack deployment is
 * the calendar, or the sign-in in a browser without a session. On an API-only
 * server "/" is nothing, so the default is swapped for a page this API serves
 * itself, which hands off to the app. A callback the caller chose deliberately is
 * left alone.
 */
export function withVerifiedLanding(url: string) {
  return url.replace(/([?&]callbackURL=)(%2F|\/)?$/, `$1${encodeURIComponent(VERIFIED_LANDING)}`);
}
