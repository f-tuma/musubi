import {
  Outlet,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { signInsEndedCookieNotice } from "@musubi/types";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { AnnouncementGate } from "~/calendar/components/AnnouncementDialog";
import { stopChangeStores } from "~/calendar/change-stores";
import { signOutAndReset } from "~/offline/sign-out";
import { RouteState } from "~/components/route-state";
import { AUTH_EXPIRED_EVENT, authClient } from "./auth-client";
import { sessionConfirmed, sessionUnknown } from "./session-signal";
import { useSignInsEnded } from "./sign-ins-ended";
import { useSessionUser } from "./use-session-user";

export function SessionGate() {
  const session = authClient.useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const redirecting = useRef(false);
  // Changes that ended with a session nobody chose to end. The login page tells.
  const unsaved = useRef(0);
  // The session cannot be confirmed with no network, and treating that as "not
  // signed in" would send someone with a perfectly good cookie to the login
  // page — where there is nothing to log in against either. The last known
  // account stands in; the server decides again the moment it can be reached.
  const { fromSnapshot, user } = useSessionUser();
  const notice = signInsEndedCookieNotice(useSignInsEnded(), user?.id);
  const offlineSession = !session.data && fromSnapshot;

  useEffect(() => {
    function refreshSession() {
      // A 401 can mean a cookie that only needed re-reading, or a session that is
      // genuinely over. Ask the server which, because only the second is a
      // departure — and then the cache and the snapshot belong to nobody, so
      // they go the same way as on a deliberate sign-out. A request that fails
      // outright answers neither question and is left to the offline path.
      void authClient
        .getSession()
        .then((result) => {
          // Better Auth resolves HTTP failures with { data: null, error }.
          // Only an explicit 401 or a successful empty response confirms that
          // the session is gone; a failed check must not erase local state.
          if (result.error && result.error.status !== 401) return sessionUnknown();
          if (result.data) return session.refetch();
          unsaved.current += stopChangeStores(queryClient);
          return signOutAndReset({ chosen: false, queryClient });
        })
        .catch(sessionUnknown)
        .finally(() => router.invalidate());
    }

    window.addEventListener(AUTH_EXPIRED_EVENT, refreshSession);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, refreshSession);
  }, [queryClient, router, session]);

  // Every read of the session ends here, whether this tab, its focus, the
  // network or a sign-in in another tab asked for it.
  const confirmedUser = session.isRefetching || session.error ? undefined : session.data?.user.id;
  const unanswered = !session.isRefetching && session.error && session.error.status !== 401;
  useEffect(() => {
    if (confirmedUser) sessionConfirmed(confirmedUser);
    else if (unanswered) sessionUnknown();
  }, [confirmedUser, unanswered]);

  useEffect(() => {
    if (
      session.isPending ||
      session.data ||
      offlineSession ||
      redirecting.current
    ) {
      return;
    }

    redirecting.current = true;
    unsaved.current += stopChangeStores(queryClient);
    void navigate({
      replace: true,
      search: {
        redirect: `${location.pathname}${location.searchStr}`,
        unsaved: unsaved.current || undefined,
      },
      to: "/login",
    });
  }, [
    location.pathname,
    location.searchStr,
    navigate,
    offlineSession,
    queryClient,
    session.data,
    session.isPending,
  ]);

  if (session.isPending) {
    return (
      <RouteState busy title="Opening your calendar…" />
    );
  }

  // Offline with a known account: the calendar renders from its snapshot rather
  // than a dead end.
  if (offlineSession) {
    return <Outlet />;
  }

  if (!session.data) {
    return (
      <RouteState busy title="Taking you to sign in…" />
    );
  }

  return (
    <>
      {/* One dialog at a time: the news waits until the sign-in notice is closed. */}
      {notice ? null : <AnnouncementGate />}
      <Outlet />
    </>
  );
}
