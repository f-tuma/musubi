import { BottomSheetFrame } from "@/components/ui/BottomSheetFrame";
import { useModalAnimation } from "@/hooks/useModalAnimation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useEffect, useRef, useState } from "react";
import { Alert, AppState, ScrollView, Text, View } from "react-native";
import { Feather } from "@expo/vector-icons";
import { Tap } from "@/components/ui/Tap";
import { SettingRowAction } from "@/components/SettingRow";
import { ProviderIcon } from "./ProviderIcon";
import { uuidv7 } from "uuidv7";
import { spacing, typeSizes } from "@musubi/design-system";
import {
  eventDeliveryActions,
  eventDeliveryDiscardDetail,
  eventDeliveryRetryLabel,
  eventDeliveryExplanation,
  eventDeliveryLabel,
  providerReminderDescription,
  caldavAlarmDescription,
  providerRsvpNotice,
  providerRsvpResponseLabel,
} from "@musubi/calendar";
import type {
  EventDelivery,
  EventDeliveryConflict,
  EventDeliveryContent,
  EventDeliveryInbox,
  EventDeliveryResolutionRequest,
  EventDeliveryTarget,
} from "@musubi/types";
import { useServer } from "@/contexts/ServerContext";
import { colors, fonts, styles } from "@/constants/theme";
import { ModalPortal } from "@/components/ui/ModalPortal";
import { Btn } from "@/components/ui/Btn";
import { EventDeliveryRequestError, useApi } from "@/services/api";
import { confirm } from "@/lib/confirm";
import { refreshEventData } from "@/hooks/useRefreshData";
import { useDeliveryRefreshStore } from "@/store/useDeliveryRefreshStore";

export type EventDeliveryModalProps = {
  visible: boolean;
  eventId?: string;
  connectionId?: string;
  onClose: () => void;
};

export default function EventDeliveryModal(props: EventDeliveryModalProps) {
  const { apiUrl, authClient } = useServer();
  const { data: session } = authClient.useSession();
  if (!props.visible || !apiUrl || !session?.user.id) return null;
  return (
    <DeliveryBody
      key={`${apiUrl}:${session.user.id}:${props.connectionId ?? "home"}:${props.eventId ?? "inbox"}`}
      {...props}
    />
  );
}

// Remounting on identity changes discards every receipt and comparison. Nothing
// is written to the event cache or composer; each open starts with a server read.
export function DeliveryBody({
  eventId,
  connectionId,
  onClose,
}: EventDeliveryModalProps) {
  const api = useApi();
  const insets = useSafeAreaInsets();
  const version = useDeliveryRefreshStore((state) => state.version);
  const [selectedId, setSelectedId] = useState(eventId);
  const [receipt, setReceipt] = useState<EventDelivery>();
  const [inbox, setInbox] = useState<EventDeliveryInbox>();
  const [readError, setReadError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const readKey = JSON.stringify([
    selectedId ?? null,
    connectionId ?? null,
    version,
  ]);
  const [settledRead, setSettledRead] = useState<{
    key: string;
    scope: string;
  } | null>(null);
  const readScope = JSON.stringify([selectedId ?? null, connectionId ?? null]);
  const loading = settledRead?.scope !== readScope;
  const [busy, setBusy] = useState(false);
  const [discarding, setDiscarding] = useState<string>();
  const [comparison, setComparison] = useState<{
    preview: EventDeliveryConflict;
    request: EventDeliveryResolutionRequest;
  }>();
  const active = useRef(true);
  const busyRef = useRef(false);
  const sequence = useRef(0);
  const inFlightScope = useRef<string | null>(null);
  const loadedPages = useRef(1);
  const refresh = () => useDeliveryRefreshStore.getState().refresh();
  useEffect(() => {
    active.current = true;
    const timer = setInterval(() => {
      if (
        AppState.currentState === "active" &&
        !inFlightScope.current &&
        !busyRef.current
      )
        refresh();
    }, 15_000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => {
      active.current = false;
      clearInterval(timer);
      subscription.remove();
    };
  }, []);
  useEffect(() => {
    // Coalesce invalidations until the whole read (including inbox pages) settles.
    // A slow response must still finish even when another poll arrives.
    if (inFlightScope.current === readScope) return;
    if (!inFlightScope.current && settledRead?.key === readKey) return;
    const current = ++sequence.current;
    inFlightScope.current = readScope;
    void (async () => {
      try {
        if (selectedId) {
          const value = await api.getEventDelivery(selectedId, connectionId);
          if (active.current && current === sequence.current) setReceipt(value);
        } else {
          let cursor: string | undefined;
          const items: EventDeliveryInbox["items"] = [];
          const pagesToRead = loadedPages.current;
          for (let page = 0; page < pagesToRead; page++) {
            const value = await api.getEventDeliveryInbox(cursor, connectionId);
            if (!active.current || current !== sequence.current) return;
            items.push(...value.items);
            cursor = value.nextCursor ?? undefined;
            if (!cursor) break;
          }
          setInbox({
            items: [
              ...new Map(items.map((item) => [item.eventId, item])).values(),
            ],
            nextCursor: cursor ?? null,
          });
        }
        if (active.current && current === sequence.current) setReadError("");
      } catch {
        if (active.current && current === sequence.current) {
          setReceipt(undefined);
          setInbox(undefined);
          setReadError(
            "Could not verify delivery. Refresh when the connection is available.",
          );
        }
      } finally {
        if (active.current && current === sequence.current) {
          inFlightScope.current = null;
          setSettledRead({ key: readKey, scope: readScope });
        }
      }
    })();
    // useApi is a new facade every render; capture the facade for this scoped read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, connectionId, version, readKey, readScope, settledRead]);

  async function run(action: () => Promise<void>, invalidate = true) {
    if (!active.current || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof EventDeliveryRequestError && cause.status === 409) {
        setComparison(undefined);
        setError(
          "The delivery state changed or cannot be resolved safely. Review a fresh comparison before trying again.",
        );
      } else
        setError(
          "Could not verify this request. Try again; the saved operation will keep its identity.",
        );
    } finally {
      busyRef.current = false;
      if (active.current) {
        setBusy(false);
        if (invalidate) refresh();
      }
    }
  }

  /** One press, as for tasks: nothing was sent, so there is nothing to confirm.
   * The server does not notify the device that asked, so it reads its events. */
  function discardChange(target: EventDeliveryTarget) {
    if (!receipt || !target.discard || busyRef.current) return;
    const { revision } = target.discard;
    setDiscarding(target.operationId!);
    void run(async () => {
      try {
        const value = await api.discardEventChange(receipt.eventId, target.operationId!, revision, connectionId);
        if (active.current) setReceipt(value);
        void refreshEventData(api, { providerSync: false }).catch((cause) => console.warn("Event refresh failed:", cause));
      } catch (cause) {
        if (active.current) setError(cause instanceof EventDeliveryRequestError && cause.status === 409 ? "This change can no longer be discarded. Refresh its status." : "Could not discard the change. Try again.");
      } finally {
        if (active.current) setDiscarding(undefined);
      }
    });
  }

  const motion = useModalAnimation(true, onClose);
  function close() {
    if (!busyRef.current) void motion.handleClose();
  }
  const confirmLabel =
    comparison?.preview.graphCreateAdoption ? "Use provider version" : comparison?.preview.caldavAlarmResolution ? (comparison.preview.caldavAlarmResolution.scope === "series" ? "Apply saved series alarm" : "Apply saved event alarm") : comparison?.preview.scopeResolution ? (comparison.preview.scopeResolution.kind === "following-delete" ? "Delete following occurrences" : comparison.preview.scopeResolution.kind === "following-create" ? "Finish future series" : comparison.preview.scopeResolution.kind === "following-update" ? "Apply following changes" : "Delete entire series") : comparison?.preview.rsvpResolution ? "Send saved response" : comparison?.preview.reminderResolution ? "Apply saved reminders" : comparison?.preview.action === "delete"
      ? "Delete remote copy"
      : comparison?.preview.action === "create"
        ? "Recreate remote copy"
        : "Apply saved changes";
  function submitComparison() {
    if (!comparison || !comparison.preview.canResolve || ((comparison.preview.scopeResolution?.kind === "following-update" && !comparison.preview.splitFuture) || (comparison.preview.scopeResolution?.kind === "following-create" && !comparison.preview.local)) || busyRef.current)
      return;
    const saved = comparison;
    confirm(
      {
        title: confirmLabel,
        confirmLabel,
        message: saved.preview.graphCreateAdoption ? "Replace the local draft with the observed provider family? The original request stays in history. No provider write is sent." : saved.preview.caldavAlarmResolution ? `${saved.preview.caldavAlarmResolution.scope === "series" ? "Apply this alarm to every occurrence in the series? " : ""}Replace only the supported alarm on the CalDAV event with the saved setting? Calendar apps deliver it. Musubi reminders are separate; both may notify you.` : saved.preview.scopeResolution ? (saved.preview.scopeResolution.kind === "following-delete" ? `Delete the occurrence originally starting ${saved.preview.scopeResolution.originalStart.value} and all later occurrences from the remote series? Earlier occurrences remain. The saved deletion in Musubi remains.` : saved.preview.scopeResolution.kind === "following-create" ? "Finish only the saved future series at its original destination? The earlier series is already saved. An already present matching future series is confirmed without another write." : saved.preview.scopeResolution.kind === "following-update" ? "Apply the saved following changes in two steps: shorten the earlier series, then create the saved future series? Delivery may finish one step at a time; retry keeps the same future series identity." : "Delete the entire remote series, including all occurrences and exceptions? The saved deletion in Musubi remains.") : saved.preview.rsvpResolution ? `Apply only your saved response and preserve the other current Google fields? ${providerRsvpNotice}` : saved.preview.reminderResolution ? "Replace your personal Google Calendar reminders with the saved settings? Event time, participants and Musubi reminders stay unchanged." :
          "Apply the version shown in this comparison? Remote differences may be replaced. Unsaved form edits are not sent.",
      },
      () => {
        // Native confirmation may outlive the modal or an account switch.
        if (!active.current) return;
        void run(async () => {
          await api.resolveEventDelivery(
            saved.preview.eventId,
            saved.preview.operationId,
            saved.request,
            connectionId,
          );
          if (active.current) {
            setComparison(undefined);
            setNotice(
              saved.preview.graphCreateAdoption ? "Provider version accepted in Musubi. No provider write was sent." : saved.preview.rsvpResolution ? "Saved response queued. Google confirmation is still pending; email delivery cannot be verified." : "Saved changes queued. Provider confirmation is still pending.",
            );
          }
        });
      },
    );
  }

  const copy = {
    fontFamily: fonts.sans,
    fontSize: typeSizes[12],
    color: colors.fg2,
  };
  return (
    <ModalPortal visible onRequestClose={close}>
      <BottomSheetFrame motion={motion} onClose={close} dismissible={!busy} header={<View style={[styles.modalTitleRow, { gap: spacing[1] }]}>
{selectedId && !eventId && !comparison ? <Tap accessibilityLabel="Back to saved deliveries" disabled={busy} onPress={() => { setSelectedId(undefined); setError(""); setNotice(""); }} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Feather name="arrow-left" size={18} color={colors.fg3} /></Tap> : null}
          <Text accessibilityRole="header" style={[styles.modalTitle, { flex: 1 }]}>
            {comparison
              ? "Review remote changes"
              : selectedId
                ? "Delivery"
                : "Unfinished deliveries"}
          </Text>
          {!comparison ? <Tap accessibilityLabel="Refresh status" disabled={busy || loading} onPress={refresh} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Feather name="refresh-cw" size={18} color={colors.fg3} /></Tap> : null}
          <Tap accessibilityLabel="About deliveries" accessibilityHint="Shows more information"
            onPress={() => Alert.alert("About deliveries", "Status of saved changes. Unsaved edits in a form are not included.\n\nUnfinished deliveries includes changes that still need delivery or attention, including deleted events. An empty list does not certify every connected calendar.")}
            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
            <Feather name="info" size={18} color={colors.fg3} />
          </Tap>
<Tap accessibilityLabel="Close delivery" disabled={busy} onPress={close} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Feather name="x" size={18} color={colors.fg3} /></Tap>
        </View>}>
        <ScrollView
          contentContainerStyle={{
            padding: spacing[4],
            paddingBottom: spacing[4] + insets.bottom,
            gap: spacing[3],
          }}
        >
          {error ? (
            <Text accessibilityRole="alert" style={copy}>
              {error}
            </Text>
          ) : null}
          {notice ? (
            <Text accessibilityLiveRegion="polite" style={copy}>
              {notice}
            </Text>
          ) : null}
          {comparison ? (
            <>
              {comparison.preview.scopeResolution?.kind === "following-create" ? <Text style={copy}>Finish future series · original start {comparison.preview.scopeResolution.originalStart.value}. The earlier series is already saved.</Text> : comparison.preview.scopeResolution?.kind === "following-delete" ? <Text style={copy}>Delete this and following · original start {comparison.preview.scopeResolution.originalStart.value}. Earlier occurrences remain.</Text> : comparison.preview.scopeResolution?.kind === "following-update" ? <Text style={copy}>Change this and following · original start {comparison.preview.scopeResolution.originalStart.value}. Delivery uses two steps and keeps the saved future series identity.</Text> : comparison.preview.scopeResolution?.kind === "series-delete" ? <Text style={copy}>Entire series · all occurrences and exceptions.</Text> : null}
              {comparison.preview.rsvpResolution ? <>
                <Text style={copy}>{providerRsvpNotice}</Text>
                <Text style={copy}>Saved Google response: {providerRsvpResponseLabel(comparison.preview.rsvpResolution.desired)}</Text>
                <Text style={copy}>Current Google response: {providerRsvpResponseLabel(comparison.preview.rsvpResolution.remote)}</Text>
              </> : comparison.preview.caldavAlarmResolution ? <>
                <Text style={copy}>Saved CalDAV event alarm: {caldavAlarmDescription(comparison.preview.caldavAlarmResolution.desired)}</Text>
                <Text style={copy}>Current CalDAV event alarm: {caldavAlarmDescription(comparison.preview.caldavAlarmResolution.remote)}</Text>
              </> : comparison.preview.reminderResolution ? (
                <>
                  <Text style={copy}>Google Calendar sends these notifications; other apps may notify separately.</Text>
                  <Text style={copy}>Saved Google reminders: {providerReminderDescription({ provider: "google", overrides: [], ...comparison.preview.reminderResolution.desired })}</Text>
                  <Text style={copy}>Current Google reminders: {providerReminderDescription(comparison.preview.reminderResolution.remote)}</Text>
                </>
              ) : <>
              {comparison.preview.splitFuture ? <DeliveryContent title="Saved future series" content={comparison.preview.splitFuture} absent="Future series unavailable" /> : null}
              <DeliveryContent
                title={comparison.preview.scopeResolution?.kind === "following-create" ? "Saved future series" : comparison.preview.splitFuture ? "Saved earlier series" : "Saved in Musubi"}
                content={comparison.preview.local}
                absent="Saved deletion / no local copy"
              />
              <DeliveryContent
                title="Remote copy"
                content={comparison.preview.remote}
                absent="Not found at the provider"
              />
              </>}
              {!comparison.preview.canResolve ? (
                <Text accessibilityRole="alert" style={copy}>
                  {comparison.preview.reason === "reconnect-required"
                    ? "Reconnect this account, then load a new comparison."
                    : "The provider state or write permission does not allow a safe resolution."}
                </Text>
              ) : null}
              <Btn
                label="Cancel comparison"
                disabled={busy}
                variant="secondary"
                onPress={() => {
                  setComparison(undefined);
                  setError("");
                }}
              />
              <Btn
                label={confirmLabel}
                variant="destructive"
                loading={busy}
                disabled={!comparison.preview.canResolve || ((comparison.preview.scopeResolution?.kind === "following-update" && !comparison.preview.splitFuture) || (comparison.preview.scopeResolution?.kind === "following-create" && !comparison.preview.local))}
                onPress={submitComparison}
              />
            </>
          ) : (
            <>
              {loading ? <Text style={copy}>Checking delivery…</Text> : null}
              {readError && !loading ? (
                <Text accessibilityRole="alert" style={copy}>
                  {readError}
                </Text>
              ) : null}
              {receipt && receipt.eventId === selectedId ? (
                <>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: spacing[2] }}>
                    <Feather name="archive" size={15} color={colors.fg3} accessible={false} />
                  <Text style={copy}>
                    {receipt.localRevision !== null
                      ? "Saved version in Musubi"
                      : "Retained delivery records"}
                  </Text>
                  </View>
                  {receipt.targets.length === 0 ? (
                    <Text style={copy}>
                      No external destinations are visible. This does not
                      confirm other writes.
                    </Text>
                  ) : null}
                  {receipt.targets.map((target) => {
                    const actions = eventDeliveryActions(target);
                    return (
                      <View key={target.targetId} style={{ gap: spacing[2] }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: spacing[2] }}>
                          <ProviderIcon provider={target.provider} />
                        <Text
                          accessibilityRole="header"
                          style={[copy, { fontFamily: fonts.sansMedium, flex: 1 }]}
                        >
                          {target.calendarName ?? "Former calendar"} ·{" "}
                          {target.provider}
                        </Text>
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing[2], padding: spacing[3], backgroundColor: colors.bg3, borderColor: colors.line, borderWidth: 1, borderRadius: 8 }}>
                        <Feather name="file-text" size={15} color={colors.fg3} accessible={false} />
                        <Text style={[copy, { fontFamily: fonts.serif, flex: 1 }]}>
                          {eventDeliveryLabel(target)}.{" "}
                          {eventDeliveryExplanation(target)}
                          {actions.discard ? ` ${eventDeliveryDiscardDetail(target)}.` : ""}
                          {target.latestRevision !== target.revision
                            ? " A newer saved change is waiting behind this operation."
                            : ""}
                        </Text>
                        </View>
                        {target.updatedAt ? (
                          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing[2] }}>
                            <Feather name="clock" size={15} color={colors.fg3} accessible={false} />
                          <Text style={[copy, { flex: 1 }]}>
                            Record updated {target.updatedAt.toLocaleString()}
                          </Text>
                          </View>
                        ) : null}
                        {target.retryAt ? (
                          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing[2] }}>
                            <Feather name="refresh-cw" size={15} color={colors.fg3} accessible={false} />
                          <Text style={[copy, { flex: 1 }]}>
                            Next attempt no earlier than{" "}
                            {target.retryAt.toLocaleString()}
                          </Text>
                          </View>
                        ) : null}
                        {!target.owned ? (
                          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing[2] }}>
                            <Feather name="lock" size={15} color={colors.fg3} accessible={false} />
                          <Text style={[copy, { flex: 1 }]}>
                            Only the connection owner can retry or resolve this
                            operation.
                          </Text>
                          </View>
                        ) : null}
                        {actions.retry ? (
                          <Btn
                            label={eventDeliveryRetryLabel(target)}
                            style={{ marginTop: spacing[3] }}
                            variant="secondary"
                            disabled={busy || loading}
                            onPress={() =>
                              void run(async () => {
                                await api.retryEventDelivery(
                                  receipt.eventId,
                                  target.operationId!,
                                  connectionId,
                                );
                                if (active.current)
                                  setNotice(
                                    "Retry requested. Provider confirmation is still pending.",
                                  );
                              })
                            }
                          />
                        ) : null}
                        {actions.discard ? <Btn label="Discard change" variant="secondary" loading={discarding === target.operationId} disabled={busy || loading} onPress={() => discardChange(target)} /> : null}
                        {target.alarmDiscardRevision !== undefined ? <Btn label="Discard saved alarm change" variant="secondary" disabled={busy || loading} onPress={() => confirm({ title: "Discard saved alarm change", confirmLabel: "Discard saved alarm change", message: "Stop trying to apply this saved alarm? The current CalDAV event will be read on the next sync. This does not undo a change the server may already have accepted." }, () => { if (!active.current) return; void run(async () => { await api.discardEventAlarm(receipt.eventId, target.operationId!, target.alarmDiscardRevision!, connectionId); if (active.current) setNotice("Saved alarm change discarded. The current CalDAV event will be read on the next sync."); }); })} /> : null}
                        {actions.review ? (
                          <Btn
                            label="Review changes"
                            variant="secondary"
                            disabled={busy || loading}
                            onPress={() =>
                              void run(async () => {
                                const preview =
                                  await api.getEventDeliveryConflict(
                                    receipt.eventId,
                                    target.operationId!,
                                    connectionId,
                                  );
                                if (active.current)
                                  setComparison({
                                    preview,
                                    request: preview.graphCreateAdoption ? { kind: "graph-create-adoption", mutationID: uuidv7(), expectedRevision: preview.localRevision!, stateVersion: preview.graphCreateAdoption.stateVersion } : {
                                      mutationId: uuidv7(),
                                      expectedLocalRevision:
                                        preview.localRevision,
                                      expectedLatestOperationId:
                                        preview.latestOperationId,
                                      expectedRemoteExists:
                                        preview.remote !== null,
                                      expectedRemoteEtag: preview.remoteEtag,
                                      ...(preview.scopeResolution ? { expectedScopeResolution: preview.scopeResolution } : {}),
                                      ...(preview.rsvpResolution ? { expectedRsvpBaselineVersion: preview.rsvpResolution.baselineVersion } : {}),
                                      ...(preview.caldavAlarmResolution ? { expectedReminderStateVersion: preview.caldavAlarmResolution.stateVersion } : preview.reminderResolution ? { expectedReminderStateVersion: preview.reminderResolution.stateVersion } : {}),
                                      ...(preview.masterRevision !== undefined
                                        ? {
                                            expectedMasterRevision:
                                              preview.masterRevision,
                                          }
                                        : {}),
                                    },
                                  });
                              })
                            }
                          />
                        ) : null}
                      </View>
                    );
                  })}
                </>
              ) : null}
              {!selectedId && inbox?.items.length === 0 ? (
                <Text style={copy}>
                  No unfinished deliveries.
                </Text>
              ) : null}
              {!selectedId && inbox?.items.length ? <View>
                {inbox.items.map((item) => (
                  <SettingRowAction key={item.eventId} label={item.savedTitle || "Untitled event"}
                    disabled={busy} onPress={() => { setSelectedId(item.eventId); setError(""); setNotice(""); }} />
                ))}
              </View> : null}
              {!selectedId && inbox?.nextCursor ? (
                <Btn
                  label="Load more"
                  variant="secondary"
                  disabled={busy || settledRead?.key !== readKey}
                  onPress={() => {
                    if (inFlightScope.current) return;
                    const current = sequence.current;
                    void run(async () => {
                      const page = await api.getEventDeliveryInbox(
                        inbox.nextCursor!,
                        connectionId,
                      );
                      if (active.current && current === sequence.current) {
                        loadedPages.current++;
                        setInbox({
                          items: [
                            ...new Map(
                              [...inbox.items, ...page.items].map((item) => [
                                item.eventId,
                                item,
                              ]),
                            ).values(),
                          ],
                          nextCursor: page.nextCursor,
                        });
                      }
                    }, false);
                  }}
                />
              ) : null}
            </>
          )}
        </ScrollView>

     </BottomSheetFrame>
    </ModalPortal>
  );
}

function DeliveryContent({
  title,
  content,
  absent,
}: {
  title: string;
  content: EventDeliveryContent | null;
  absent: string;
}) {
  const copy = {
    fontFamily: fonts.sans,
    fontSize: typeSizes[12],
    color: colors.fg2,
  };
  return (
    <View style={{ gap: spacing[2] }}>
      <Text
        accessibilityRole="header"
        style={[copy, { fontFamily: fonts.sansMedium }]}
      >
        {title}
      </Text>
      <Text style={copy}>{content?.title ?? absent}</Text>
      {content ? (
        <>
          {content.originalStart ? (
            <Text style={copy}>
              One occurrence · original {content.originalStart.value}
            </Text>
          ) : null}
          {content.isCanceled !== undefined ? (
            <Text style={copy}>
              Status: {content.isCanceled ? "Cancelled" : "Active"}
            </Text>
          ) : null}
          {content.timeModel?.kind === "zoned" ? (
            <Text style={copy}>
              Series time zone: {content.timeModel.timeZone} ·{" "}
              {content.timeModel.startLocal} – {content.timeModel.endLocal}
            </Text>
          ) : null}
          <Text style={copy}>
            {content.isAllDay
              ? `All day: ${content.start.toISOString().slice(0, 10)} – ${content.end.toISOString().slice(0, 10)}`
              : `${content.start.toLocaleString()} – ${content.end.toLocaleString()}`}
          </Text>
          <Text style={copy}>Location: {content.location || "None"}</Text>
          <Text style={copy}>Description: {content.description || "None"}</Text>
          <Text style={copy}>
            Recurrence:{" "}
            {content.originalStart
              ? "Occurrence of a series"
              : content.recurrence || "Does not repeat"}
          </Text>
        </>
      ) : null}
    </View>
  );
}
