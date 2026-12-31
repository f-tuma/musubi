import { GOOGLE_AVAILABILITY_SCOPE } from "@musubi/types";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  connectCaldav,
  connectFederatedServer,
  disconnectAccount,
  disconnectFederatedServer,
  getCalendars,
  getInvitePreview,
  getServerCapabilities,
  joinCalendar,
  syncProviderCalendars,
} from "~/api/resources";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { useFederatedWorkspace } from "~/calendar/federated-workspace";
import {
  caldavConnectedAccount,
  caldavHasFailedCalendar,
  caldavStillUnread,
  type CaldavConnectedAccount,
  type Calendar,
  type ParsedInvite,
} from "@musubi/types";
import { ApiError } from "~/api/http";

// Calendar scopes are requested at connect time — distinct from sign-in, which
// only needs identity. Better Auth links the extra account server-side.
const GOOGLE_CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist",
  "https://www.googleapis.com/auth/calendar.calendars",
];
const MICROSOFT_CALENDAR_SCOPES = ["Calendars.ReadWrite"];

export function providerConnectionScopes(provider: "google" | "microsoft", availability = false) {
  const calendars = provider === "google" ? [...GOOGLE_CALENDAR_SCOPES, ...(availability ? [GOOGLE_AVAILABILITY_SCOPE] : [])] : MICROSOFT_CALENDAR_SCOPES;
  const tasks = provider === "google" ? "https://www.googleapis.com/auth/tasks" : "Tasks.ReadWrite";
  return [...calendars, tasks];
}

// Linking a provider is a full-page trip to Google or Microsoft and back, so no
// React state survives it. This marker does — sessionStorage is per tab and
// outlives a navigation — and it is what tells the returning page that it has an
// import to run rather than a fresh visit to ignore.
const PENDING_LINK_KEY = "musubi:linking-provider";

export function rememberProviderLink(provider: string) {
  try {
    window.sessionStorage.setItem(PENDING_LINK_KEY, provider);
  } catch {
    // Private mode: the link still works, the import just waits for the
    // scheduler like it did before.
  }
}

function peekPendingProviderLink() {
  try {
    return window.sessionStorage.getItem(PENDING_LINK_KEY) !== null;
  } catch {
    return false;
  }
}

function takePendingProviderLink() {
  try {
    const provider = window.sessionStorage.getItem(PENDING_LINK_KEY);
    // Read once. A second render, or a later reload of the same tab, must not
    // trigger another import.
    window.sessionStorage.removeItem(PENDING_LINK_KEY);
    return provider ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Finishes a provider link after the browser comes back from the provider.
 *
 * Better Auth stores the account, but an account with no calendars is invisible:
 * the connections list is built from the calendars that carry a provider and an
 * account id. Without this the person sees exactly nothing until the background
 * sync happens to run, which is minutes later and looks like a failure.
 *
 * Belongs to the route, not the workspace: it has to keep running while the
 * workspace is behind its data gate and through canonical Page redirects.
 */
export function useProviderLinkReturn(userId: string) {
  const queryClient = useQueryClient();
  const origin = getServerOrigin();
  const started = useRef(false);
  // Peeked, not consumed, so the very first paint after the round trip already
  // says "importing" instead of "no connected accounts".
  const [state, setState] = useState(() => ({
    error: undefined as string | undefined,
    importing: peekPendingProviderLink(),
    linked: false,
  }));

  useEffect(() => {
    // Wait for the real account. `useSessionUser` starts out "anonymous" while
    // the session resolves, and importing under that id would invalidate query
    // keys nobody is watching — and consume the marker before the right id
    // arrives. The ref, not the effect, is what makes this run once: the effect
    // re-runs the moment the id changes.
    if (started.current || userId === "anonymous") return;
    const provider = takePendingProviderLink();
    if (!provider) return;
    started.current = true;

    const settle = (error?: string) => {
      // Refetch either way: a sync that failed on one account may still have
      // imported another.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.calendars(origin, userId),
      });
      void queryClient.invalidateQueries({
        queryKey: ["events", origin, userId],
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.tasks(origin, userId),
      });
      setState({ error, importing: false, linked: true });
    };

    void syncProviderCalendars({ provider }).then(
      () => settle(),
      (reason: unknown) =>
        settle(
          reason instanceof Error ? reason.message : "The import did not finish.",
        ),
    );
  }, [origin, queryClient, userId]);

  return state;
}

/** Whether an account waits for the person to sign in to it again. One that only
 * does not answer is read again by itself and asks for nothing. */
export function useAccountAttention(userId: string): boolean {
  const origin = getServerOrigin();
  const { data: ownAccount } = useQuery({
    queryFn: ({ signal }) => getCalendars(signal),
    queryKey: queryKeys.calendars(origin, userId),
    select: (calendars) => calendars.some((calendar) => calendar.syncStatus === "reconnect_required"),
  });
  const { data: servers } = useFederatedWorkspace(userId);
  return ownAccount || servers?.servers.some((server) => server.state === "unauthorized") || false;
}

export function useConnections(userId: string) {
  const queryClient = useQueryClient();
  const origin = getServerOrigin();
  const calendarsKey = queryKeys.calendars(origin, userId);
  const syncKey = ["connections-sync", origin, userId];
  const refreshing = useIsMutating({ mutationKey: syncKey }) > 0;

  const capabilities = useQuery({
    queryFn: ({ signal }) => getServerCapabilities(signal),
    // Server capabilities rarely change within a session.
    queryKey: ["server-capabilities", origin],
    staleTime: 5 * 60_000,
  });

  const refreshCalendars = () => {
    void queryClient.resetQueries({ queryKey: ["availability", origin, userId] });
    void queryClient.invalidateQueries({ queryKey: calendarsKey });
    void queryClient.invalidateQueries({
      queryKey: ["events", origin, userId],
    });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.tasks(origin, userId),
    });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.federated(origin, userId),
    });
  };

  const connect = useMutation({
    mutationFn: (input: {
      password: string;
      serverUrl: string;
      username: string;
    }) => connectCaldav(input),
    onSuccess: refreshCalendars,
  });

  const refresh = useMutation({
    mutationKey: syncKey,
    // Every own provider, or one account when it is given.
    mutationFn: (input?: { provider: string; accountId: string }) => syncProviderCalendars(input),
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: ["availability", origin, userId] });
      queryClient.removeQueries({ queryKey: ["availability", origin, userId, "intervals"] });
    },
    // A failed account may follow successful imports or a committed ACL
    // downgrade. Reconcile every reader even when the sync request fails.
    onSettled: async () => {
      await Promise.all([
        queryClient.resetQueries({ queryKey: ["availability", origin, userId] }),
        queryClient.invalidateQueries({ queryKey: calendarsKey }),
        queryClient.invalidateQueries({ queryKey: ["events", origin, userId] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.tasks(origin, userId) }),
      ]);
    },
  });

  // Reads one CalDAV account again and answers what is still not read. A
  // failed answer that names the account (a newer server) judges each calendar
  // on its own: `failed` tells whether one of them failed, and `error` is the
  // answer to show then. Without that, only success tells: each calendar the
  // account has was read, so only a calendar it no longer has stays, and
  // `failed` is unknown. Only calendars fetched after that read count: the
  // refresh refetches them once it is answered, so the list was stored again
  // since the request, that last fetch succeeded and none is owed. Otherwise
  // nothing is taken as read.
  const checkCaldavUnread = async (
    account: CaldavConnectedAccount,
  ): Promise<{ left: CaldavConnectedAccount | undefined; failed?: boolean; error?: unknown }> => {
    const before = queryClient.getQueryState(calendarsKey)?.dataUpdateCount ?? 0;
    try {
      await refresh.mutateAsync({ provider: "caldav", accountId: account.id });
    } catch (error) {
      const named = error instanceof ApiError ? caldavConnectedAccount(error.body) : undefined;
      if (named?.id !== account.id) throw error;
      const failed = caldavHasFailedCalendar(named);
      return { left: named, failed, error: failed ? error : undefined };
    }
    const after = queryClient.getQueryState(calendarsKey);
    const fresh = !!after && after.dataUpdateCount > before && after.status === "success" && !after.isInvalidated;
    return { left: caldavStillUnread(account, fresh ? queryClient.getQueryData<Calendar[]>(calendarsKey) ?? [] : []) };
  };

  const disconnect = useMutation({
    mutationFn: (input: { accountId: string; provider: string }) =>
      disconnectAccount(input),
    onSuccess: refreshCalendars,
  });

  const disconnectFederated = useMutation({
    mutationFn: (server: string) => disconnectFederatedServer(server),
    onSuccess: refreshCalendars,
  });

  // Accepting an invite: a link for this server is a plain join, one for another
  // server runs the federation handshake on the home server.
  const acceptInvite = useMutation({
    mutationFn: async (invite: ParsedInvite) => {
      if (invite.server) {
        await connectFederatedServer(invite.server, invite.token);
        return;
      }
      const preview = await getInvitePreview(invite.token);
      await joinCalendar(preview.id, invite.token);
    },
    onSuccess: refreshCalendars,
  });

  return {
    acceptInvite: acceptInvite.mutateAsync,
    capabilities,
    refreshConnectedCalendars: refresh.mutateAsync,
    checkCaldavUnread,
    refreshing,
    connectCaldav: connect.mutateAsync,
    disconnectAccount: disconnect.mutateAsync,
    disconnectFederatedServer: disconnectFederated.mutateAsync,
  };
}
