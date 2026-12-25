import { useTaskRefreshStore } from "@/store/useTaskRefreshStore";
import { useDeliveryRefreshStore } from "@/store/useDeliveryRefreshStore";
import { getEventLifecycle, useEventsStore } from "@/store/useEventsStore";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION } from "@musubi/types";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import * as Network from "expo-network";
import { keepStream } from "@/lib/keptStream";
import { recordServerDiagnostic } from "@/lib/serverDiagnostics";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { minClientVersionOf, useUpdateRequiredStore } from "@/store/useUpdateRequiredStore";
import { useAttendeesStore } from "@/store/useAttendeesStore";
import { useServer } from "@/contexts/ServerContext";
import { useRefreshData } from "@/hooks/useRefreshData";
import { serializeEventRefresh } from "@/lib/eventSync";
import { notifySessionExpired } from "@/lib/signOut";
import { reconnectChanges } from "@/services/changes";

export function useConnectToEventStream() {
  // apiUrl comes from ServerContext (SecureStore-backed, self-host aware) — the
  // same origin every other request uses, so the SSE stream tracks a custom
  // server URL too.
  const { authClient, apiUrl } = useServer();
  // The stored session names it without the network, so an app opened offline
  // still starts the stream, and its first opening brings the missed changes.
  const token = authClient.useSession().data?.session.token;
  const {
    localAddEvent,
    localUpdateEvent,
    localRemoveEvent,
    localRemoveCalendarEvents,
  } = useEventsStore();
  const { localUpdateCalendar, localRemoveCalendar } = useCalendarsStore();
  const setAttendees = useAttendeesStore((s) => s.setAttendees);
  // "external_sync" = the server's scheduled provider sync found changes → run a
  // silent delta refresh (WITHOUT re-triggering the provider sync — that'd loop).
  // Ref so the SSE effect doesn't resubscribe every render. Refreshes from all
  // hook instances share one queue, so reconnect catch-up cannot race launch.
  const refresh = useRefreshData();
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  });
  const streamRef = useRef<ReturnType<typeof keepStream> | undefined>(undefined);
  const streamedLifecycle = useRef<number | undefined>(undefined);
  const silentRefresh = async (full = false) => {
    useDeliveryRefreshStore.getState().refresh();
    useTaskRefreshStore.getState().refresh();
    try {
      await refreshRef.current({ providerSync: false, full });
    } catch (e) {
      console.warn("SSE-triggered refresh failed:", e);
    }
  };

  // Offline → online (airplane mode off, wifi back): sync right away instead
  // of waiting out the SSE retry cycle. Reinstall for a new server/auth client
  // so its lifecycle guard follows that scope even if the tab stays mounted.
  useEffect(() => {
    const lifecycle = getEventLifecycle();
    let cancelled = false;
    const isOffline = ({ isConnected, isInternetReachable }: Network.NetworkState) =>
      isConnected === false || isInternetReachable === false;
    let wasOffline: boolean | undefined;
    // An app opened without a network gets it back as well.
    Network.getNetworkStateAsync().then(
      (state) => { wasOffline ??= isOffline(state); },
      (e) => console.warn("The network state could not be read:", e),
    );
    const sub = Network.addNetworkStateListener(
      (state) => {
        if (cancelled || lifecycle !== getEventLifecycle()) return;
        const offline = isOffline(state);
        if (wasOffline && !offline) {
          reconnectChanges();
          streamRef.current?.tryNow();
          silentRefresh(true);
        }
        wasOffline = offline;
      },
    );
    return () => { cancelled = true; sub.remove(); };
  }, [apiUrl, authClient]);

  useEffect(() => {
    if (!apiUrl || !token) return;
    const lifecycle = getEventLifecycle();
    let cancelled = false;
    const isCurrent = () => !cancelled && lifecycle === getEventLifecycle();
    const applyLiveMutation = (mutation: () => void | Promise<void>) => {
      void serializeEventRefresh(async () => {
        // A frame may wait behind a network refresh. Account/server reset must
        // invalidate it before it can repopulate the next session's cache.
        if (isCurrent()) await mutation();
      }).catch((e) => { if (isCurrent()) console.warn("SSE event apply failed:", e); });
    };

    const handleMessage = (event: { data?: string | null }) => {
      if (!isCurrent() || !event.data) return;
      let data: any;
      try {
        data = JSON.parse(event.data);
      } catch {
        console.warn("Ignoring malformed SSE message.");
        return;
      }

      if (["event_created", "event_updated", "event_removed", "calendar_updated", "calendar_removed"].includes(data.type))
        useDeliveryRefreshStore.getState().refresh();

      const toEvent = (p: any) => ({
        ...p,
        start: new Date(p.start),
        end: new Date(p.end),
      });

      switch (data.type) {
        case "task_created":
        case "task_updated":
        case "task_removed":
          useTaskRefreshStore.getState().refresh();
          break;
        case "event_created":
          applyLiveMutation(() => localAddEvent(toEvent(data.payload)));
          break;
        case "event_updated":
          applyLiveMutation(() => localUpdateEvent(toEvent(data.payload)));
          break;
        case "event_removed":
          if (
            !Number.isSafeInteger(data.payload?.revision) ||
            data.payload.revision < 1
          ) {
            // An access-loss frame may refer to an already purged row. Reconcile
            // authoritatively instead of evicting a possibly newer cached event.
            silentRefresh(true);
          } else
            applyLiveMutation(() => localRemoveEvent(toEvent(data.payload)));
          break;
        case "calendar_updated":
          useTaskRefreshStore.getState().refresh();
          applyLiveMutation(() => {
            localUpdateCalendar(data.payload);
          });
          break;
        case "calendar_removed":
          useTaskRefreshStore.getState().refresh();
          applyLiveMutation(async () => {
            localRemoveCalendar(data.payload);
            await localRemoveCalendarEvents(data.payload.id);
          });
          break;
        case "attendance_changed":
          setAttendees(data.payload.eventID, data.payload.attendees);
          break;
        case "external_sync":
          silentRefresh();
          break;
        case "settings_updated":
          refreshRef
            .current({ settingsOnly: true })
            .catch((e) => console.warn("Settings refresh failed:", e));
          break;
        // Another device of this user changed a reminder rule. Only that user's
        // own connections receive it, and rescheduling is the whole point:
        // "remind me an hour before" set on the laptop has to reach the phone
        // that will actually ring.
        case "reminders_updated":
          silentRefresh();
          break;
        // A connected Musubi server changed something; the home server relays it
        // (ADR-005). Remote rows are pulled per server, so refresh rather than
        // patching a payload from a foreign origin into the local stores.
        case "federated_sync":
          silentRefresh();
          break;
        default:
          console.warn(`Uknown event type: ${data.type}`);
      }
    };

    let asking = false;
    const subscribe = (bearer: string) => {
      // Every open after the first, or after a failed one, catches up lost frames.
      // A new session token replaces the stream, and the first open of the new one
      // comes after whatever was sent in between.
      // ponytail: full home snapshot; add link tombstones if this becomes costly.
      let opened = streamedLifecycle.current === lifecycle;
      streamedLifecycle.current = lifecycle;
      let disconnected = false;
      const headers = {
        Authorization: `Bearer ${bearer}`,
        [CLIENT_VERSION_HEADER]: PRODUCT_VERSION,
      };
      const stream = keepStream(`${apiUrl}/api/stream`, headers, {
        opened: () => {
          if (!isCurrent()) return;
          recordServerDiagnostic("← SSE /api/stream");
          if (opened || disconnected) silentRefresh(true);
          opened = true;
          disconnected = false;
        },
        message: handleMessage,
        lost: (status, body) => {
          if (!isCurrent()) return stream.close();
          // Written into the same ring buffer the request log reads. A stream that
          // opens and never delivers looks exactly like a quiet calendar, and the
          // diagnostics screen had no way to tell those apart.
          if (!disconnected) recordServerDiagnostic("× SSE /api/stream");
          disconnected = true;
          if (status === 426) {
            // Only another version of the app can change this answer.
            stream.close();
            useUpdateRequiredStore.getState().require({ apiUrl, minClientVersion: minClientVersionOf(body) });
          }
          if (status === 401 && !asking) {
            asking = true;
            void followSession().finally(() => { asking = false; });
          }
        },
      });
      streamRef.current = stream;
      if (AppState.currentState === "background") stream.background();
      // The server refuses this token, and the stream would offer it forever.
      const followSession = async () => {
        const { data, error } = await authClient.getSession();
        // Without an answer the stream's next try asks again.
        if (!isCurrent() || error) return;
        if (!data) return notifySessionExpired();
        if (data.session.token === bearer) return;
        stream.close();
        subscribe(data.session.token);
      };
    };

    // One stream, to the home server. Federated servers used to get a stream
    // each (member token as bearer); since ADR-005 the home server subscribes to
    // them on our behalf and relays their events as `federated_sync`, so remote
    // calendars stay live without this device holding a credential — and a
    // freshly accepted server starts streaming immediately instead of on the
    // next app start.
    subscribe(token);
    const foreground = AppState.addEventListener("change", (state) => {
      if (!isCurrent()) return;
      if (state === "background") streamRef.current?.background();
      if (state === "active") streamRef.current?.foreground();
    });
    return () => {
      cancelled = true;
      foreground.remove();
      streamRef.current?.close();
      streamRef.current = undefined;
    };
  }, [apiUrl, authClient, token]);
}
