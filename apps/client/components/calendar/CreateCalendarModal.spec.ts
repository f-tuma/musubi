import { beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";
import type { Calendar } from "@musubi/types";

const state = vi.hoisted(() => ({ values: [] as unknown[], index: 0, mounted: false }));
// Shallow native host boundary: run the real component's callbacks without
// booting Expo or an animation runtime.
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: () => void) => { if (!state.mounted) { state.mounted = true; effect(); } },
  useMemo: (make: () => unknown) => make(),
  useState: (value: unknown) => {
    const index = state.index++;
    if (!(index in state.values)) state.values[index] = typeof value === "function" ? value() : value;
    return [state.values[index], (next: unknown) => { state.values[index] = next; }];
  },
}));
vi.mock("react-native", () => ({ Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView", View: "View", TextInput: "TextInput", Alert: { alert: vi.fn() } }));
vi.mock("@/constants/theme", () => ({ colors: {}, fonts: {}, styles: {} }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ authClient: { useSession: () => ({ data: { user: { id: "me" } } }) } }) }));
vi.mock("@/hooks/useModalAnimation", () => ({ useModalAnimation: () => ({ handleClose: vi.fn() }) }));
vi.mock("@/hooks/useRefreshData", () => ({ useRefreshData: () => vi.fn() }));
vi.mock("@/store/useCalendarsStore", () => ({ useCalendarsStore: () => [] }));
vi.mock("@/services/api", () => ({ useApi: () => ({}) }));
vi.mock("@/components/ui/ModalPortal", () => ({ ModalPortal: "Modal" }));
vi.mock("@/components/ui/Tap", () => ({ Tap: "Tap" }));
vi.mock("@/components/ui/Btn", () => ({ Btn: "Btn" }));
vi.mock("@/components/calendar/ProviderIcon", () => ({ ProviderIcon: "ProviderIcon" }));
vi.mock("react-native-gesture-handler", () => ({ GestureDetector: "GestureDetector", GestureHandlerRootView: "GestureHandlerRootView" }));
vi.mock("react-native-reanimated", () => ({ default: { View: "AnimatedView" } }));
vi.mock("@expo/vector-icons", () => ({ Feather: "Icon" }));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-file-system", () => ({}));
vi.mock("@/lib/haptics", () => ({ success: vi.fn(), warn: vi.fn() }));

const { default: CreateCalendarModal } = await import("./CreateCalendarModal");

type Props = { label?: string; onPress?: () => unknown; onChangeText?: (text: string) => void; children?: ReactNode };
function find(node: ReactNode, match: (props: Props) => boolean): Props | undefined {
  if (Array.isArray(node)) return node.map((child) => find(child, match)).find(Boolean);
  if (!isValidElement<Props>(node)) return;
  return match(node.props) ? node.props : find(node.props.children, match);
}

beforeEach(() => { state.values = []; state.index = 0; state.mounted = false; });

it.each([
  ["google", "#7a8ba3"],
  ["microsoft", "#123456"],
  [null, "#b3492f"],
])("renaming a %s calendar keeps its stored color %s", async (provider, color) => {
  const calendar = { id: "c1", creatorID: "me", name: "Old", color, members: [], provider, accountId: "a1", providerDefaultCalendar: false } as Calendar;
  const onEdit = vi.fn(async (_calendar: Calendar) => {});
  const render = () => {
    state.index = 0;
    return CreateCalendarModal({ calendar, visible: true, onClose: vi.fn(), onCreate: vi.fn(), onEdit });
  };
  render();
  find(render(), (props) => Boolean(props.onChangeText))!.onChangeText!("New");
  await find(render(), (props) => props.label === "Save")!.onPress!();
  expect(onEdit).toHaveBeenCalledOnce();
  expect(onEdit.mock.calls[0]![0]).toMatchObject({ name: "New", color });
});
