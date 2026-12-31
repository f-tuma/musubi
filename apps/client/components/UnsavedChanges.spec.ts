import type { ReactElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ leave: undefined as (() => void) | undefined, notice: undefined as string | undefined }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useEffect: (effect: () => void | (() => void)) => { h.leave = effect() ?? undefined; }, useState: (initial: unknown) => [initial, vi.fn()] }));
vi.mock("react-native", () => ({ ScrollView: "ScrollView", Text: "Text", View: "View" }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@/components/ui/BottomSheetFrame", () => ({ BottomSheetFrame: "BottomSheetFrame" }));
vi.mock("@/components/ui/Btn", () => ({ Btn: "Btn" }));
vi.mock("@/components/ui/ErrorText", () => ({ ErrorText: "Text" }));
vi.mock("@/components/ui/ModalPortal", () => ({ ModalPortal: "ModalPortal" }));
vi.mock("@/components/ui/Tap", () => ({ Tap: "Tap" }));
vi.mock("@/constants/layout", () => ({ tabBarHeight: () => 48 }));
vi.mock("@/constants/theme", () => ({ colors: {}, fonts: {}, styles: {} }));
vi.mock("@/hooks/useModalAnimation", () => ({ useModalAnimation: vi.fn() }));
vi.mock("@/hooks/useUnsavedChanges", () => ({ unsavedErrorText: vi.fn(), useUnsavedChanges: () => ({ entries: [], notice: h.notice }) }));
vi.mock("@/services/changes", () => ({ resumeChanges: vi.fn() }));
vi.mock("@/store/useSettingsStore", () => ({ useSettingsStore: () => false }));

const { UnsavedChanges } = await import("./UnsavedChanges");
const { useUnsavedBarStore } = await import("@/store/useUnsavedBarStore");
type Bar = ReactElement<{ onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void; style: object }>;
const barOf = (props: { inline?: boolean }) =>
  (UnsavedChanges(props) as ReactElement<{ children: [Bar, unknown] }> | null)?.props.children[0].props;
const barStyle = (props: { inline?: boolean }) => barOf(props)?.style;

beforeEach(() => { h.notice = "1 change not saved yet."; });

it("rests on the tab bar, and takes its own place in a window that covers the tab bar", () => {
  expect(barStyle({})).toMatchObject({ bottom: 48, position: "absolute" });
  expect(barStyle({ inline: true })).not.toHaveProperty("position");
});

it("takes no place while there is nothing to say", () => {
  h.notice = undefined;
  expect(barStyle({ inline: true })).toBeUndefined();
});

it("tells the tabs how much it takes, and gives it back when it goes", () => {
  barOf({})!.onLayout!({ nativeEvent: { layout: { height: 49 } } });
  expect(useUnsavedBarStore.getState().height).toBe(49);
  h.leave!();
  expect(useUnsavedBarStore.getState().height).toBe(0);

  expect(barOf({ inline: true })!.onLayout).toBeUndefined();
  expect(h.leave).toBeUndefined();
});
