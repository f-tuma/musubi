import CalendarDetail from "@/components/calendar/CalendarDetailModal";
import { CalendarGroup, ReorderableCalendarList } from "@/components/calendar/ReorderableCalendarList";
import { useSettingsStore } from "@/store/useSettingsStore";
import CreateCalendarModal from "@/components/calendar/CreateCalendarModal";
import SyncCalendarModal from "@/components/calendar/SyncCalendarModal";
import { colors, styles } from "@/constants/theme";
import { Calendar, providerAccessLeft, providerFlavor } from "@musubi/types";
import { useApi } from "@/services/api";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useShownEvents } from "@/services/eventChanges";
import { Feather } from "@expo/vector-icons";
import { useMemo, useState } from "react";
import { Alert, Linking, RefreshControl, ScrollView, View } from "react-native";
import { useRefreshData } from "@/hooks/useRefreshData";
import { frame } from "@musubi/i18n/areas/frame";
import { useText } from "@musubi/i18n/react";
import { PageHeader } from "@/components/frame/PageHeader";
import { Btn } from "@/components/ui/Btn";
import { Empty } from "@/components/ui/Empty";
import { confirm } from "@/lib/confirm";
import { warn } from "@/lib/haptics";
import { showToast } from "@/components/ui/Toast";
import { userFacingError } from "@/lib/network";
import { queueSettingsPatch } from "@/services/settingsSync";


export default function CalendarsPage() {
  const t = useText(frame);
  const api = useApi();
  const { calendars, addCalendar, removeCalendar, updateCalendar } = useCalendarsStore();
  const events = useShownEvents();
  const [createModalVisible, setCreateModalVisible] = useState(false);
  const [syncModalVisible, setSyncModalVisible] = useState(false);
  const [calendarDetailVisible, setCalendarDetailVisible] = useState(false);
  const [prefilledCalendar, setPrefilledCalendar] = useState<Calendar | null>(null);

  const refresh = useRefreshData();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = async function runRefresh() {
    setRefreshing(true);
    try { await refresh(); }
    catch (e) {
      console.error(e);
      showToast({
        message: userFacingError(e, "Could not refresh calendars."),
        actionLabel: "Retry",
        onAction: () => setTimeout(() => { void runRefresh(); }, 320),
      });
    }
    finally { setRefreshing(false); }
  };

  const eventCountByCal = useMemo(() => {
    const map: Record<string, number> = {};
    events.forEach(e => {
      e.calendars.forEach(calId => {
        map[calId] = (map[calId] ?? 0) + 1;
      });
    });
    return map;
  }, [events]);

  const settings = useSettingsStore();
  const { calendarOrder, setCalendarOrder } = settings;

  // Group calendars: native Musubi first, then one section per connected account.
  // Rows and account groups follow the user's saved drag order; the default
  // (personal) calendar is pinned to the very top.
  const groups = useMemo<CalendarGroup[]>(() => {
    const orderIdx = (id: string) => {
      const i = calendarOrder.indexOf(id);
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    const native: Calendar[] = [];
    const map = new Map<string, CalendarGroup>();
    const counts: Record<string, number> = {};
    for (const c of calendars) {
      if (!c.provider || !c.accountId) { native.push(c); continue; }
      const key = `${c.provider}:${c.accountId}`;
      if (!map.has(key)) {
        counts[c.provider] = (counts[c.provider] ?? 0) + 1;
        const flavor = providerFlavor(c);
        const name = flavor === "google" ? "Google" : flavor === "apple" ? "iCloud" : flavor === "caldav" ? "CalDAV" : c.provider;
        const label = c.accountLabel || `${name} Account ${counts[c.provider]}`;
        map.set(key, {
          key,
          title: label,
          provider: c.provider,
          accountId: c.accountId,
          syncStatus: c.syncStatus,
          syncErrorCode: c.syncErrorCode,
          calendars: [],
        });
      }
      map.get(key)!.calendars.push(c);
    }
    native.sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0) || orderIdx(a.id) - orderIdx(b.id));
    const accounts = [...map.values()];
    for (const g of accounts) g.calendars.sort((a, b) => orderIdx(a.id) - orderIdx(b.id));
    accounts.sort((a, b) =>
      Math.min(...a.calendars.map(c => orderIdx(c.id))) - Math.min(...b.calendars.map(c => orderIdx(c.id))));
    const result: CalendarGroup[] = [];
    if (native.length) result.push({ key: "native", title: "Musubi", native: true, calendars: native });
    result.push(...accounts);
    return result;
  }, [calendars, calendarOrder]);

  // Persist a new drag order: local store first (instant), then the server.
  const persistOrder = (ids: string[]) => {
    setCalendarOrder(ids);
    queueSettingsPatch(api, { calendarOrder: ids }).catch((e) => {
      console.error("Order save failed:", e);
      showToast({ message: userFacingError(e, "Calendar order could not be saved.") });
    });
  };

  const handleOpenCalendar = (calendar: Calendar) => {
    setPrefilledCalendar(calendar);
    setCalendarDetailVisible(true);
  };

  const handleDisconnect = (provider: string, accountId: string, label: string) => {
    confirm(
      {
        title: `Disconnect ${label}?`,
        message: "Its calendars and their events will be removed from Musubi.",
        confirmLabel: "Disconnect",
      },
      async () => {
        try {
          const left = providerAccessLeft(await api.disconnectAccount(provider, accountId));
          await onRefresh();
          // The account is gone from Musubi, but the provider did not confirm
          // the end of Musubi's access: say so, with the place to remove it.
          if (left) {
            Alert.alert(
              `Musubi still has access at ${left.name}`,
              `${label} is disconnected. To end Musubi's access at ${left.name} as well, remove it in your ${left.name} account.`,
              [
                ...left.links.map((link) => ({ text: link.label, onPress: () => void Linking.openURL(link.href) })),
                { text: "Not now", style: "cancel" as const },
              ],
            );
          }
        }
        catch (e) { console.error(e); warn(); Alert.alert("Could not disconnect", userFacingError(e)); }
      },
    );
  };

  return (
    <View style={styles.screen}>
      <PageHeader title={t("calendars.title")} />
      <View style={[styles.modalButtons, { backgroundColor: colors.surfaceCanvas }]}>
        <Btn
          label="Create Calendar"
          style={{ flex: 1 }}
          icon={<Feather size={14} name="plus" color={colors.controlOnFill} />}
          onPress={() => setCreateModalVisible(true)}
        />
        <Btn
          label="Sync Calendar"
          style={{ flex: 1 }}
          variant="secondary"
          icon={<Feather size={14} name="refresh-cw" color={colors.textSecondary} />}
          onPress={() => setSyncModalVisible(true)}
        />
      </View>
      <ScrollView showsVerticalScrollIndicator={false} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}>
        <View style={{ height: 1, backgroundColor: colors.borderSubtle }} />

        {calendars.length === 0 && <Empty text="No calendars yet" />}

        <ReorderableCalendarList
          groups={groups}
          eventCount={eventCountByCal}
          onOpen={handleOpenCalendar}
          onDisconnect={(g) => handleDisconnect(g.provider!, g.accountId!, g.title)}
          onReconnect={(g) => g.provider === "musubi"
            // Federation has no re-authorization: the member token is only
            // replaced by accepting a new invite, so the sync modal (OAuth /
            // CalDAV providers) would be a dead end here.
            ? showToast({ message: `Ask for a new invite link to ${g.title} and open it to reconnect.` })
            : setSyncModalVisible(true)}
          onReorder={persistOrder}
        />
      </ScrollView>
      <CreateCalendarModal
        visible={createModalVisible}
        onCreate={(calendar) => addCalendar(calendar, api)}
        onClose={() => setCreateModalVisible(false)}
        onEdit={async (c) => { await updateCalendar(c, api); }}
      />
      <SyncCalendarModal
        visible={syncModalVisible}
        onClose={() => setSyncModalVisible(false)}
        // Full (not delta) sync: a newly connected account's events predate the
        // delta cursor, so a delta wouldn't pull them (same trap as invite join).
        onConnected={() => {
          // Connection flows already completed their scoped provider import.
          refresh({ full: true, providerSync: false }).catch(() => { });
        }}
      />
      <CalendarDetail
        calendar={prefilledCalendar}
        visible={calendarDetailVisible}
        onClose={() => setCalendarDetailVisible(false)}
        onEdit={(cal) => setPrefilledCalendar(cal)}
        onDelete={(calendar) => {
          setPrefilledCalendar(null);
          // The provider can refuse (e.g. Google won't delete a primary
          // calendar) — the store aborts the local removal, surface why.
          removeCalendar(calendar, api).catch((e) =>
            Alert.alert("Failed to delete", userFacingError(e)));
        }}
      />
    </View>
  );
}
