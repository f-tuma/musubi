import { nativeRadii } from "@musubi/design-system";
import { colors, fonts, styles } from "@/constants/theme";
import { useModalAnimation } from "@/hooks/useModalAnimation";
import { Pressable, Text, View, ScrollView } from "react-native";
import { ModalPortal as Modal } from "@/components/ui/ModalPortal";
import { Feather } from "@expo/vector-icons";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Swipeable from "react-native-gesture-handler/ReanimatedSwipeable";
import { Calendar, can } from "@musubi/types";
import { useEffect, useRef, useState } from "react";
import { useApi } from "@/services/api";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { Avatar } from "@/components/Avatar";
import { Tap } from "@/components/ui/Tap";
import { confirm } from "@/lib/confirm";
import * as haptics from "@/lib/haptics";
import { showToast } from "@/components/ui/Toast";
import { userFacingError } from "@/lib/network";

type Member = { id: string; name: string; image?: string | null; role: string };

type Props = {
  calendar: Calendar | null,
  visible: boolean,
  onClose: () => void,
}

const ASSIGNABLE: ("viewer" | "editor" | "owner")[] = ["viewer", "editor", "owner"];

export default function MemberRolesModal({ calendar, visible, onClose }: Props) {
  const api = useApi();
  const { loadCalendars } = useCalendarsStore();
  const insets = useSafeAreaInsets();
  const { slideStyle, fadeStyle, gesture, handleClose } = useModalAnimation(visible, onClose);

  const [members, setMembers] = useState<Member[]>([]);
  const [pending, setPending] = useState<string | null>(null); // userID being updated
  const canManage = can(calendar?.role, "manageMembers"); // only owners edit roles
  // Personal calendars and provider mirrors can't change owners. A mirror must
  // stay bound to the user/account that owns its provider credentials.
  const canTransferOwnership = !calendar?.isDefault && !calendar?.provider;
  const assignable = canTransferOwnership ? ASSIGNABLE : ASSIGNABLE.filter(r => r !== "owner");
  const swipeRefs = useRef<Map<string, { close: () => void }>>(new Map());

  useEffect(() => {
    if (!visible || !calendar) return;
    api.getCalendarMembers(calendar.id).then(setMembers).catch((error) => {
      setMembers([]);
      showToast({ message: userFacingError(error, "Could not load calendar members.") });
    });
  }, [visible, calendar?.id]);

  const changeRole = async (userID: string, role: "viewer" | "editor" | "owner") => {
    setPending(userID);
    try {
      await api.setMemberRole(calendar!.id, userID, role);
      haptics.success();
      setMembers(prev => prev.map(m => m.id === userID ? { ...m, role } : m));
      if (role === "owner") {
        // We just stepped down to editor — refresh members + calendars so
        // creatorID and our role reflect the transfer.
        api.getCalendarMembers(calendar!.id).then(setMembers).catch(() => { });
        api.getCalendars().then(loadCalendars).catch(() => { });
      }
    } catch (error) {
      haptics.warn();
      showToast({ message: userFacingError(error, "Could not update this member.") });
    } finally {
      setPending(null);
    }
  };

  const confirmTransfer = (member: Member) => {
    confirm({
      title: "Transfer ownership",
      message: `Make ${member.name} the owner? You will become an editor.`,
      confirmLabel: "Transfer",
    }, () => changeRole(member.id, "owner"));
  };

  const confirmKick = (member: Member, close?: () => void) => {
    close?.(); // fold the swipeable back while the confirm is up
    confirm({
      title: "Remove member",
      message: `Remove ${member.name} from this calendar?`,
      confirmLabel: "Remove",
    }, async () => {
      setPending(member.id);
      try {
        await api.removeMember(calendar!.id, member.id);
        setMembers(prev => prev.filter(m => m.id !== member.id));
      } catch (error) {
        haptics.warn();
        showToast({ message: userFacingError(error, "Could not remove this member.") });
      } finally {
        setPending(null);
      }
    });
  };

  return (
    <Modal
      visible={visible}
      onRequestClose={handleClose}
      animationType="none"
      transparent={true}
      statusBarTranslucent={true}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Animated.View style={[styles.modalOverlay, fadeStyle]}>
          <Pressable style={{ flex: 1 }} onPress={handleClose} accessible={false} />
        </Animated.View>

          <Animated.View style={[styles.modalSheet, fadeStyle, slideStyle]}>
            <GestureDetector gesture={gesture}>
              <View collapsable={false}>
            <View style={styles.modalHandle} />
            <View style={styles.modalTitleRow}>
              <Text style={styles.modalTitle}>Members</Text>
            </View>
              </View>
            </GestureDetector>
            <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 16, gap: 12 }} showsVerticalScrollIndicator={false}>
              {members.map((m) => {
                const isOwner = m.id === calendar?.creatorID;
                const kickable = canManage && !isOwner;
                const row = (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 12, backgroundColor: colors.surfacePanel }}>
                    <Avatar name={m.name} image={m.image} size={40} />
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontFamily: fonts.sans, fontSize: 14, color: colors.textPrimary }}>{m.name}</Text>
                    </View>
                    {isOwner ? (
                      // Non-clickable pill, sized to line up with the role toggle below.
                      <View style={{
                        backgroundColor: colors.surfaceSunken, borderRadius: nativeRadii.pill, padding: 2,
                      }}>
                        <View style={{ paddingHorizontal: 12, paddingVertical: 5 }}>
                          <Text style={{ fontFamily: fonts.sans, fontSize: 11, color: colors.textSecondary }}>Owner</Text>
                        </View>
                      </View>
                    ) : !canManage ? (
                      // Non-owners see the role in the same non-clickable pill.
                      <View style={{
                        backgroundColor: colors.surfaceSunken, borderRadius: nativeRadii.pill, padding: 2,
                      }}>
                        <View style={{ paddingHorizontal: 12, paddingVertical: 5 }}>
                          <Text style={{ fontFamily: fonts.sans, fontSize: 11, color: colors.textSecondary }}>
                            {m.role === "viewer" ? "Viewer" : "Editor"}
                          </Text>
                        </View>
                      </View>
                    ) : (
                      <View style={{
                        flexDirection: "row",
                        backgroundColor: colors.surfaceSunken, borderRadius: nativeRadii.pill, padding: 2, gap: 2,
                        opacity: pending === m.id ? 0.4 : 1,
                      }}>
                        {assignable.map((role) => (
                          <Tap
                            key={role}
                            haptic="select"
                            disabled={pending === m.id || m.role === role}
                            onPress={() => role === "owner" ? confirmTransfer(m) : changeRole(m.id, role)}
                            style={{
                              paddingHorizontal: 12, paddingVertical: 5, borderRadius: nativeRadii.pill,
                              backgroundColor: m.role === role ? colors.controlFill : "transparent",
                            }}
                          >
                            <Text style={{
                              fontFamily: fonts.sans, fontSize: 11,
                              color: m.role === role ? colors.controlOnFill : colors.textSecondary,
                            }}>
                              {role === "viewer" ? "View" : role === "editor" ? "Edit" : "Owner"}
                            </Text>
                          </Tap>
                        ))}
                      </View>
                    )}
                  </View>
                );

                if (!kickable) return <View key={m.id}>{row}</View>;
                return (
                  <Swipeable
                    key={m.id}
                    ref={(r) => { if (r) swipeRefs.current.set(m.id, r); }}
                    overshootRight={false}
                    overshootLeft={false}
                    rightThreshold={48}
                    onSwipeableOpen={() => confirmKick(m, () => swipeRefs.current.get(m.id)?.close())}
                    renderRightActions={() => (
                      <View style={{ backgroundColor: colors.accentPrimary, justifyContent: "center", alignItems: "center", width: 96 }}>
                        <Feather name="user-minus" size={18} color={colors.surfaceCanvas} />
                        <Text style={{ color: colors.surfaceCanvas, fontSize: 11, marginTop: 2 }}>Remove</Text>
                      </View>
                    )}
                  >
                    {row}
                  </Swipeable>
                );
              })}
            </ScrollView>
          </Animated.View>

      </GestureHandlerRootView>
    </Modal>
  );
}
