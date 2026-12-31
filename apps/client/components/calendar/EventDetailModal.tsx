import { calendarPigment, nativeRadii } from "@musubi/design-system";
import { ProviderEventDetails } from "./ProviderEventDetails";
import { uuidv7 } from "uuidv7";
import { Event, hasKnownEventTime, providerFlavor } from "@musubi/types";
import { ProviderIcon } from "./ProviderIcon";
import { colors, fonts, styles } from "@/constants/theme";
import { useModalAnimation } from "@/hooks/useModalAnimation";
import { Feather } from "@expo/vector-icons";
import {
	Pressable,
	Text,
	View,
	ScrollView,
	Linking,
	Platform,
} from "react-native";
import { ModalPortal as Modal } from "@/components/ui/ModalPortal";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import {
	GestureDetector,
	GestureHandlerRootView,
} from "react-native-gesture-handler";
import { useSettingsStore } from "@/store/useSettingsStore";
import { applyEventScope, forkEvent, linkEvent, removeEvent, updateEvent, useShownEvents } from "@/services/eventChanges";
import { WaitingMark } from "@/components/WaitingMark";
import { useApi, type Attendee } from "@/services/api";
import { useEffect, useState } from "react";
import CalendarPickerModal from "./CalendarPickerModal";
import { Tap } from "@/components/ui/Tap";
import { Avatar } from "@/components/Avatar";
import { useServer } from "@/contexts/ServerContext";
import { useAttendeesStore } from "@/store/useAttendeesStore";
import {
	ATTENDANCE_CHOICES,
	groupAttendees,
	nextChoice,
} from "@/lib/attendance";
import { chooseOption, confirm } from "@/lib/confirm";
import { formatDateLong, formatTime } from "@/lib/datetimeFormat";
import {
	eventCalendarEditable,
	eventEditable,
	eventRemovable,
	eventScopeRequest,
	type EditScope,
	excludeOccurrence,
	endSeriesBefore,
	withSeriesEditIntent,
	noteParts,
} from "@musubi/calendar";
import { syncScheduledReminders } from "@/services/notifications";
import { showToast } from "@/components/ui/Toast";
import { userFacingError } from "@/lib/network";

type Props = {
	event: Event | null;
	observationRevision?: number;
	visible: boolean;
	onClose: () => void;
	onEdit: (event: Event) => void;
};

const openMaps = (location: string) => {
	const query = encodeURIComponent(location);
	const url = Platform.OS === "ios" ? `maps:?q=${query}` : `geo:0,0?q=${query}`;
	Linking.openURL(url);
};

export default function EventDetailModal({
	event,
	observationRevision,
	visible,
	onClose,
	onEdit,
}: Props) {
	const { calendars } = useCalendarsStore();

	const api = useApi();
	const { authClient } = useServer();
	const { data: session } = authClient.useSession();
	const userID = session?.user.id;
	const events = useShownEvents();
	const [linkVisible, setLinkVisible] = useState(false);
	const [forkVisible, setForkVisible] = useState(false);
	const [unlinkVisible, setUnlinkVisible] = useState(false);

	// Attendees live in a shared store so the SSE "attendance_changed" frame can
	// update an open modal. Fetched fresh on open (stale entry shows meanwhile);
	// missing entry (offline / fetch failed) → section stays hidden.
	const { byEvent, setAttendees } = useAttendeesStore();
	const attendees = event ? byEvent[event.id] : undefined;
	useEffect(() => {
		if (visible && event?.hasAttendees)
			api
				.getEventAttendees(event)
				.then((a) => setAttendees(event.id!, a))
				.catch(() => {});
		// api is a fresh object every render — deps on it would refetch in a loop
	}, [visible, event?.id, event?.hasAttendees]);

	// Collapsed by default on every open; tap the facepile to expand.
	const [attendeesOpen, setAttendeesOpen] = useState(false);
	useEffect(() => {
		setAttendeesOpen(false);
	}, [visible]);

	const mine = userID
		? attendees?.find((a) => a.id === userID)?.status
		: undefined;
	// The count and the facepile are about who is coming; a "can't go" belongs in
	// the list, not in the row of faces.
	const going = attendees?.filter((a) => a.status === "going") ?? [];
	const answer = async (tapped: Attendee["status"]) => {
		if (!event || !userID || !attendees || !session) return;
		const next = nextChoice(mine, tapped);
		// Optimistic write; the server's list (PUT response or SSE frame) replaces it.
		const without = attendees.filter((a) => a.id !== userID);
		setAttendees(
			event.id!,
			next === "none"
				? without
				: [
						...without,
						{
							id: userID,
							name: session.user.name,
							image: session.user.image,
							status: next,
						},
					],
		);
		try {
			setAttendees(event.id!, await api.setAttendance(event, next));
		} catch (error) {
			setAttendees(event.id!, attendees); // revert
			showToast({
				message: userFacingError(error, "Your answer could not be saved."),
			});
		}
	};

	// Editing content (and deleting) is governed by the event's HOME (origin) calendar —
	// same rule the server enforces. Not the calendar you happen to be viewing it in.
	const canEditContent = !!event && eventEditable(event, calendars, userID);
	const canDelete = canEditContent && eventRemovable(event, calendars);

	// Unlink = remove from a non-origin calendar you can edit (home is removed via Delete).
	const canUnlink =
		!!event &&
		calendars.some(
			(c) =>
				event.calendars.includes(c.id) &&
				c.id !== event.originCalendarID &&
				eventCalendarEditable(c),
		);

	const { timeFormat, dateFormat } = useSettingsStore();

	const insets = useSafeAreaInsets();
	const { slideStyle, fadeStyle, gesture, handleClose } = useModalAnimation(
		visible,
		onClose,
	);

	// `event` carries the tapped occurrence's start/end; the store row holds the
	// series master (true anchor times) — updates must be built from the master.
	const master = events.find((e) => e.id === (event?.seriesID ?? event?.id));
	const deleteScope = async (scope: EditScope) => {
		if (!event || !master) return;
		try {
			await applyEventScope(master, eventScopeRequest(master, event, scope, undefined, uuidv7), api);
			handleClose();
		} catch (error) { showToast({ message: userFacingError(error, "This occurrence could not be removed.") }); }
	};

	const deleteAll = async () => {
		if (!event) return;
		if (master?.recurrence && hasKnownEventTime(master)) return deleteScope("series");
		try {
			await removeEvent(event, api); // cascade from origin
			handleClose();
		} catch (error) {
			showToast({ message: userFacingError(error, "This event could not be removed.") });
		}
	};
	const saveDeletionRule = async (updated: Event) => {
		try {
			const { updates } = withSeriesEditIntent({ updates: [updated], creates: [] });
			await updateEvent(updates[0], api);
			await syncScheduledReminders([updated], { onlyEventIDs: [updated.id] }).catch(() => {});
			handleClose();
		} catch (error) {
			showToast({ message: userFacingError(error, "This occurrence could not be removed.") });
		}
	};
	const deleteThisOccurrence = () => {
		if (!event || !master?.recurrence) return deleteAll();
		if (hasKnownEventTime(master)) return deleteScope("occurrence");
		const updated = {
			...master,
			recurrence: excludeOccurrence(master.recurrence, event.start),
		};
		return saveDeletionRule(updated);
	};
	const deleteFollowing = () => {
		if (!event || !master?.recurrence) return deleteAll();
		if (hasKnownEventTime(master)) return deleteScope("following");
		// Ending before the first occurrence would leave an invisible husk.
		if (event.start.getTime() <= master.start.getTime()) return deleteAll();
		const updated = {
			...master,
			recurrence: endSeriesBefore(master.recurrence, event.start),
		};
		return saveDeletionRule(updated);
	};

	// Identity color: origin calendar first, else first visible linked calendar.
	const identity =
		calendars.find((c) => c.id === event?.originCalendarID) ??
		calendars.find((c) => event?.calendars.includes(c.id));
	const accent = identity ? calendarPigment(identity.color).color : colors.textSecondary;

	const sameDay =
		event &&
		new Date(new Date(event.start).setHours(0, 0, 0, 0)).getTime() ===
			new Date(new Date(event.end).setHours(0, 0, 0, 0)).getTime();
	const durationLabel = (() => {
		if (!event || event.isAllDay) return null;
		const mins = Math.round(
			(new Date(event.end).getTime() - new Date(event.start).getTime()) / 60000,
		);
		if (mins <= 0) return null;
		const h = Math.floor(mins / 60),
			m = mins % 60;
		return h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
	})();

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

						{/* Identity first: brush-stroke accent + title + when. */}
						<View
							style={{
								flexDirection: "row",
								gap: 14,
								paddingHorizontal: 22,
								paddingTop: 6,
								paddingBottom: 18,
							}}
						>
							<View
								style={{
									width: 3,
									borderRadius: 2,
									backgroundColor: accent,
									alignSelf: "stretch",
									marginTop: 6,
									marginBottom: 2,
								}}
							/>
							<View style={{ flex: 1, gap: 6 }}>
								<Text style={[styles.modalTitle, { fontSize: 28, lineHeight: 32 }]}>
									{event ? <WaitingMark item={event} size={18} /> : null}
									{event?.title}
								</Text>
								<Text
									style={{
										fontFamily: fonts.sans,
										fontSize: 14,
										color: colors.textSecondary,
									}}
								>
									{event && formatDateLong(event.start, dateFormat)}
									{!event || sameDay
										? ""
										: " – " + formatDateLong(event.end, dateFormat)}
								</Text>
								{!event?.isAllDay && (
									<Text
										style={{
											fontFamily: fonts.sans,
											fontSize: 13,
											color: colors.textSecondary,
										}}
									>
										{event && formatTime(event.start, timeFormat)}
										{" – "}
										{event && formatTime(event.end, timeFormat)}
										{durationLabel ? `  ·  ${durationLabel}` : ""}
									</Text>
								)}
								{event?.isAllDay && (
									<Text
										style={{
											fontFamily: fonts.sans,
											fontSize: 13,
											color: colors.textSecondary,
										}}
									>
										All day
									</Text>
								)}
							</View>
						</View>
						  </View>
						</GestureDetector>

						<ScrollView
							style={{ flexShrink: 1 }}
							showsVerticalScrollIndicator={false}
						>
							{/* Where it lives — quiet metadata under the identity block. No
                  bottom border when nothing follows (avoids an empty "section"). */}
							<View
								style={[
									styles.fieldContainer,
									{ paddingTop: 12, paddingBottom: 12 },
									!(
										event?.location ||
										event?.url ||
										event?.description ||
										event?.hasAttendees
									) && { borderBottomWidth: 0 },
								]}
							>
								<ScrollView horizontal showsHorizontalScrollIndicator={false}>
									<View style={styles.horizontalPillView}>
										{event?.calendars.map((cal) => {
											const calendar = calendars.find((c) => c.id === cal);
											if (!calendar) return null;
											const isOrigin = event?.originCalendarID === cal;
											const locked = !eventCalendarEditable(calendar);
											return (
												<View
													key={cal}
													accessible
													accessibilityLabel={`${calendar.name} calendar${isOrigin ? ", Home calendar" : ""}${locked ? ", read-only" : ""}`}
													style={[styles.pill, isOrigin && styles.pillEmphasized, isOrigin && { borderColor: colors.borderMedium }]}
												>
													{calendar.provider ? (
														<ProviderIcon provider={providerFlavor(calendar)} color={calendarPigment(calendar.color).color} />
													) : locked ? (
														<Feather name="lock" size={11} color={calendarPigment(calendar.color).color} />
													) : (
														<View
															style={[styles.colorDot, { backgroundColor: calendarPigment(calendar.color).color }]}
														/>
													)}
													{calendar.provider && locked ? <Feather name="lock" size={11} color={colors.textSecondary} /> : null}
													<Text
														style={{
															fontFamily: fonts.sans,
															fontSize: 12,
															color: colors.textSecondary,
														}}
													>
														{calendar.name}
													</Text>
												</View>
											);
										})}
									</View>
								</ScrollView>
							</View>
							{event?.location || event?.url ? (
								<View style={styles.fieldContainer}>
									{event?.location && (
										<View style={styles.modalDetailRow}>
											<Feather size={20} name="map-pin" color={colors.textSecondary} />
											<Tap style={{ flex: 1 }} onPress={() => openMaps(event.location!)}>
												<Text
													numberOfLines={1}
													ellipsizeMode="tail"
													style={{
														color: colors.textSecondary,
														textDecorationLine: "underline",
													}}
												>
													{event?.location}
												</Text>
											</Tap>
										</View>
									)}
									{event?.url && (
										<View style={styles.modalDetailRow}>
											<Feather size={20} name="link" color={colors.textSecondary} />
											<Tap
												style={{ flex: 1 }}
												onPress={() => {
													Linking.openURL(event?.url!);
												}}
											>
												{/* Long links are all query params at the tail — ellipsize keeps the useful start. */}
												<Text
													numberOfLines={1}
													ellipsizeMode="tail"
													style={{
														color: colors.textSecondary,
														textDecorationLine: "underline",
													}}
												>
													{event?.url}
												</Text>
											</Tap>
										</View>
									)}
								</View>
							) : null}
							{event?.description && (
								<View style={styles.fieldContainer}>
									<Text style={styles.fieldLabel}>
										Note
									</Text>
									<View
										style={{
											padding: 12,
											backgroundColor: colors.surfaceSunken,
											borderColor: colors.borderSubtle,
											borderWidth: 1,
											borderRadius: nativeRadii.free,
										}}
									>
										<Text style={{ fontFamily: fonts.sans, color: colors.textSecondary }}>
											{noteParts(event.description).map((part, index) =>
												part.href ? (
													<Text
														accessibilityLabel={`Open ${part.href}`}
														accessibilityRole="link"
														key={`${part.href}-${index}`}
														onPress={() => Linking.openURL(part.href!)}
														style={{ color: colors.accentPrimary, textDecorationLine: "underline" }}
													>
														{part.text}
													</Text>
												) : (
													part.text
												),
											)}
										</Text>
									</View>
								</View>
							)}
							{visible && event && userID && calendars.find(calendar => calendar.id === (event.originCalendarID ?? event.calendars[0]))?.provider ? <ProviderEventDetails seriesMaster={!event.seriesID && master?.recurrence ? master : undefined} event={event} userId={userID} observationRevision={observationRevision} /> : null}
							{event?.hasAttendees && attendees && (
								// paddingHorizontal 26 (not the container's 16) — optically lines
								// up with the title block above; circles at 16 read wider than text.
								<View
									style={[
										styles.fieldContainer,
										{ borderBottomWidth: 0, paddingHorizontal: 26 },
									]}
								>
									<View
										style={{
											flexDirection: "row",
											justifyContent: "space-between",
											alignItems: "center",
											gap: 8,
											marginBottom: 10,
										}}
									>
										<Tap
											scaleTo={1}
											hitSlop={10}
											onPress={() => setAttendeesOpen((o) => !o)}
											style={{
												flexDirection: "row",
												alignItems: "center",
												gap: 4,
												flexShrink: 1,
											}}
										>
											<Text
												style={[
													styles.fieldLabel,
													{ fontFamily: fonts.sans, marginBottom: 0 },
												]}
											>
												{calendars.find(calendar => calendar.id === (event?.originCalendarID ?? event?.calendars[0]))?.provider ? "Musubi attendees" : "Attendees"} · {going.length}
											</Text>
											<Feather
												name={attendeesOpen ? "chevron-up" : "chevron-down"}
												size={14}
												color={colors.textSecondary}
											/>
										</Tap>
										<View style={{ flexDirection: "row", gap: 4 }}>
											{ATTENDANCE_CHOICES.map((choice) => {
												const chosen = mine === choice.value;
												return (
													<Tap
														key={choice.value}
														onPress={() => answer(choice.value)}
														haptic={chosen ? "warn" : "success"}
														style={{
															borderWidth: 1,
															borderColor: colors.borderMedium,
															borderRadius: nativeRadii.pill,
															padding: 2,
															backgroundColor: chosen ? colors.controlFill : "transparent",
														}}
													>
														<View
															style={{
																paddingHorizontal: 7,
																paddingVertical: 5,
															}}
														>
															<Text
																style={{
																	fontFamily: fonts.sans,
																	fontSize: 11,
																	color: chosen ? colors.controlOnFill : colors.textSecondary,
																}}
															>
																{choice.label}
															</Text>
														</View>
													</Tap>
												);
											})}
										</View>
									</View>
									{/* Facepile "falls apart" into the list on expand — one or the other, never both. */}
									{!attendeesOpen ? (
										<Tap scaleTo={1} onPress={() => setAttendeesOpen(true)}>
											<View style={{ flexDirection: "row", alignItems: "center" }}>
												{going.slice(0, 7).map((a, i) => (
													// bg1 ring separates the overlapping circles from each other
													<View
														key={a.id}
														style={{
															marginLeft: i === 0 ? 0 : -10,
															borderWidth: 2,
															borderColor: colors.surfacePanel,
															borderRadius: nativeRadii.pill,
														}}
													>
														<Avatar name={a.name} image={a.image} size={32} />
													</View>
												))}
												{going.length > 7 && (
													<View
														style={{
															marginLeft: -10,
															width: 36,
															height: 36,
															borderRadius: 18,
															borderWidth: 2,
															borderColor: colors.surfacePanel,
															backgroundColor: colors.surfaceSunken,
															alignItems: "center",
															justifyContent: "center",
														}}
													>
														<Text
															style={{
																fontFamily: fonts.sans,
																fontSize: 11,
																color: colors.textSecondary,
															}}
														>
															+{going.length - 7}
														</Text>
													</View>
												)}
											</View>
										</Tap>
									) : (
										<ScrollView
											style={{ maxHeight: 216 }}
											nestedScrollEnabled
											showsVerticalScrollIndicator={false}
										>
											<View style={{ gap: 12 }}>
												{groupAttendees(attendees).map((group) => (
													<View key={group.status} style={{ gap: 12 }}>
														<Text
															style={{
																fontFamily: fonts.sans,
																fontSize: 11,
																color: colors.textSecondary,
															}}
														>
															{group.title}
														</Text>
														{group.items.map((a) => (
															<View
																key={a.id}
																style={{
																	flexDirection: "row",
																	alignItems: "center",
																	gap: 12,
																}}
															>
																<Avatar name={a.name} image={a.image} size={32} />
																<Text
																	style={{
																		fontFamily: fonts.sans,
																		fontSize: 14,
																		color: colors.textPrimary,
																		flex: 1,
																	}}
																	numberOfLines={1}
																>
																	{a.name}
																</Text>
															</View>
														))}
													</View>
												))}
											</View>
										</ScrollView>
									)}
								</View>
							)}
						</ScrollView>
						{/* Actions ordered by frequency of use: Edit leads (brightest), sharing
                verbs sit in the middle, Delete last. */}
						<View
							style={{
								flexDirection: "row",
								justifyContent: "space-between",
								paddingBottom: insets.bottom,
								borderTopWidth: 1,
								borderTopColor: colors.borderSubtle,
							}}
						>
							{canEditContent && (
								<>
									<Tap
										style={styles.modalActionBtn}
										disabled={event ? false : true}
										onPress={() => {
											// The tapped occurrence, with its own times: saving asks
											// which occurrences the edit belongs to, the same question
											// deleting one already asks.
											onEdit(event!);
											handleClose();
										}}
									>
										<Feather size={20} name="edit-2" color={colors.textPrimary} />
										<Text style={{ color: colors.textPrimary, fontSize: 11 }}>Edit</Text>
									</Tap>
									<View style={styles.modalActionDivider} />
								</>
							)}
							<Tap
								style={styles.modalActionBtn}
								disabled={event ? false : true}
								onPress={() => setLinkVisible(true)}
							>
								<Feather size={20} name="link" color={colors.textSecondary} />
								<Text style={{ color: colors.textSecondary, fontSize: 11 }}>Link</Text>
							</Tap>
							<View style={styles.modalActionDivider} />
							<Tap
								style={styles.modalActionBtn}
								disabled={event ? false : true}
								onPress={() => setForkVisible(true)}
							>
								<Feather size={20} name="copy" color={colors.textSecondary} />
								<Text style={{ color: colors.textSecondary, fontSize: 11 }}>Fork</Text>
							</Tap>
							{canUnlink && (
								<>
									<View style={styles.modalActionDivider} />
									<Tap
										style={styles.modalActionBtn}
										disabled={event ? false : true}
										onPress={() => setUnlinkVisible(true)}
									>
										<Feather size={20} name="minus-circle" color={colors.textSecondary} />
										<Text style={{ color: colors.textSecondary, fontSize: 11 }}>Unlink</Text>
									</Tap>
								</>
							)}
							{canDelete && (
								<>
									<View style={styles.modalActionDivider} />
									<Tap
										style={styles.modalActionBtn}
										haptic="warn"
										disabled={event ? false : true}
										onPress={() => {
											if (!event) return;
											if (master?.recurrence) {
												chooseOption("Delete recurring event", undefined, [
													{
														label: "This event only",
														onPress: deleteThisOccurrence,
													},
                          ...(calendars.find(calendar => calendar.id === (master.originCalendarID ?? master.calendars[0]))?.provider === "microsoft" ? [] : [{
                            label: "This and following events",
                            onPress: deleteFollowing,
                          }]),
													{
														label: "All events",
														destructive: true,
														onPress: deleteAll,
													},
												]);
											} else {
												confirm(
													{
														title: "Delete event",
														message: "This removes the event from all calendars.",
														confirmLabel: "Delete",
													},
													deleteAll,
												);
											}
										}}
									>
										<Feather size={20} name="trash" color={colors.accentPrimary} />
										<Text style={{ color: colors.accentPrimary, fontSize: 11 }}>Delete</Text>
									</Tap>
								</>
							)}
						</View>
						<CalendarPickerModal
							title="Add to calendar"
							visible={linkVisible}
							filter={(c) => !event?.calendars.includes(c.id)}
							emptyLabel="No calendars you can add this to."
							onClose={() => setLinkVisible(false)}
							onSelect={async (calendarID) => {
								if (event) await linkEvent(event, calendarID, api);
							}}
						/>
						<CalendarPickerModal
							title="Fork to calendar"
							visible={forkVisible}
							filter={(c) => !event?.calendars.includes(c.id)}
							emptyLabel="No calendars you can fork this to."
							onClose={() => setForkVisible(false)}
							onSelect={async (calendarID) => {
								if (event) await forkEvent(event, calendarID, api);
							}}
						/>
						<CalendarPickerModal
							title="Remove from calendar"
							visible={unlinkVisible}
							filter={(c) =>
								!!event?.calendars.includes(c.id) && c.id !== event?.originCalendarID
							}
							emptyLabel="No calendars to remove this from."
							onClose={() => setUnlinkVisible(false)}
							onSelect={async (calendarID) => {
								if (event) await removeEvent(event, api, calendarID);
							}}
						/>
					</Animated.View>

			</GestureHandlerRootView>
		</Modal>
	);
}
