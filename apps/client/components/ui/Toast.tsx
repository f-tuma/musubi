import { useEffect } from "react";
import { Text, View } from "react-native";
import Animated, {
	Easing,
	runOnJS,
	useAnimatedStyle,
	useSharedValue,
	withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { create } from "zustand";
import { colors, fonts, nativeShadow } from "@/constants/theme";
import { Tap } from "@/components/ui/Tap";
import { usePathname } from "expo-router";
import { useTabBarInset } from "@/hooks/useTabBarInset";
import { motionDurations, nativeRadii } from "@musubi/design-system";

// A single bottom toast — transient message with an optional action (e.g. Undo).
// Imperative API so any code can raise one: `showToast({ message, actionLabel, onAction })`.
type Toast = {
	id: number;
	message: string;
	actionLabel?: string;
	onAction?: () => void;
	/** How long it stays; longer when there is something to take back. */
	visibleMs?: number;
};

let nextId = 0;
type ToastState = {
	toast: Toast | null;
	show: (t: Omit<Toast, "id">) => void;
	hide: () => void;
};
const useToastStore = create<ToastState>((set) => ({
	toast: null,
	show: (t) => set({ toast: { ...t, id: ++nextId } }),
	hide: () => set({ toast: null }),
}));

/** Raise a toast from anywhere (outside React too). */
export const showToast = (t: Omit<Toast, "id">) =>
	useToastStore.getState().show(t);

const VISIBLE_MS = 4200; // auto-dismiss after this
const REVEAL_MS = motionDurations.native.standard;
const TRAVEL = 14; // it only nudges up a little; the fade does the reveal
const SIGN_IN_ACTIONS_H = 154; // Forgot + Continue + gap/padding; toast sits above both
const TAB_PATHS = new Set(["/", "/calendars", "/tasks", "/agenda", "/settings"]);

// Mounted once at the app root; renders whatever toast is currently in the store.
export function ToastHost() {
	const toast = useToastStore((s) => s.toast);
	const hide = useToastStore((s) => s.hide);
	const insets = useSafeAreaInsets();
	const pathname = usePathname();
	const tabBarInset = useTabBarInset();
	const bottom =
		pathname === "/sign-in"
			? insets.bottom + SIGN_IN_ACTIONS_H
			: TAB_PATHS.has(pathname)
				? tabBarInset + 10
				: insets.bottom + 16;
	const ty = useSharedValue(TRAVEL);
	const op = useSharedValue(0);
	const reveal = useAnimatedStyle(() => ({
		transform: [{ translateY: ty.get() }],
		opacity: op.get(),
	}));

	const dismiss = () => {
		op.set(withTiming(0, {
			duration: REVEAL_MS,
			easing: Easing.inOut(Easing.ease),
		}));
		ty.set(withTiming(
			TRAVEL,
			{ duration: REVEAL_MS, easing: Easing.inOut(Easing.ease) },
			(done) => {
				if (done) runOnJS(hide)();
			},
		));
	};

	// Fade + small rise on each new toast, then arm the auto-dismiss timer.
	useEffect(() => {
		if (!toast) return;
		op.set(withTiming(1, {
			duration: REVEAL_MS,
			easing: Easing.inOut(Easing.ease),
		}));
		ty.set(withTiming(0, {
			duration: REVEAL_MS,
			easing: Easing.inOut(Easing.ease),
		}));
		const t = setTimeout(dismiss, toast.visibleMs ?? VISIBLE_MS);
		return () => clearTimeout(t);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [toast?.id]);

	if (!toast) return null;

	return (
		<View
			pointerEvents="box-none"
			style={{
				position: "absolute",
				left: 0,
				right: 0,
				bottom,
				alignItems: "center",
				paddingHorizontal: 16,
			}}
		>
			<Animated.View
				style={[
					{
						flexDirection: "row",
						alignItems: "center",
						gap: 14,
						maxWidth: 460,
						paddingHorizontal: 16,
						paddingLeft: 24,
						paddingVertical: 12,
						backgroundColor: colors.controlFill,
						borderRadius: nativeRadii.control, // round at one line, and clear of the words at five
						borderCurve: "continuous",
						boxShadow: nativeShadow("floating"),
					},
					reveal,
				]}
			>
				<Text
					style={{
						flexShrink: 1,
						fontFamily: fonts.sans,
						fontSize: 13,
						lineHeight: 18,
						color: colors.controlOnFill,
					}}
				>
					{toast.message}
				</Text>
				{toast.actionLabel && (
					<Tap
						haptic="tap"
						onPress={() => {
							toast.onAction?.();
							dismiss();
						}}
						style={{
							paddingHorizontal: 14,
							paddingVertical: 7,
							borderRadius: nativeRadii.pill,
							backgroundColor: colors.controlOnFill,
						}}
					>
						<Text
							style={{
								fontFamily: fonts.sansSemibold,
								fontSize: 13,
								color: colors.controlFill,
							}}
						>
							{toast.actionLabel}
						</Text>
					</Tap>
				)}
			</Animated.View>
		</View>
	);
}
