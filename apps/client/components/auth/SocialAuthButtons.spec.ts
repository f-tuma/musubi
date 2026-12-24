import { beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";

const { social, alert, replace, storeAppleAuthorization } = vi.hoisted(() => ({
  social: vi.fn(), alert: vi.fn(), replace: vi.fn(), storeAppleAuthorization: vi.fn(),
}));
// Shallow native host boundary: the real component's button callbacks run
// without Expo. The server offers both providers.
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: () => {},
  useState: (value: unknown) => [Array.isArray(value) ? ["google", "apple"] : value, () => {}],
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Platform: { OS: "ios" }, Alert: { alert } }));
vi.mock("react-native-svg", () => ({ default: "Svg", Path: "Path" }));
vi.mock("@/constants/theme", () => ({ colors: {}, fonts: {} }));
vi.mock("@/components/ui/Btn", () => ({ Btn: "Btn" }));
vi.mock("@/lib/haptics", () => ({ warn: vi.fn() }));
vi.mock("@/lib/pendingInvite", () => ({ takePendingInviteHref: async () => null }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.example.test", authClient: { signIn: { social } } }) }));
vi.mock("@/services/api", () => ({ useApi: () => ({ storeAppleAuthorization }) }));
vi.mock("expo-router", () => ({ useRouter: () => ({ replace }) }));
vi.mock("@react-native-google-signin/google-signin", () => ({
  GoogleSignin: { configure: vi.fn(), hasPlayServices: vi.fn(), signIn: async () => ({ data: { idToken: "token" } }) },
  isSuccessResponse: () => true,
}));
vi.mock("expo-apple-authentication", () => ({
  AppleAuthenticationScope: {},
  signInAsync: async () => ({ identityToken: "token", authorizationCode: "code", fullName: null }),
}));

const { default: SocialAuthButtons } = await import("./SocialAuthButtons");
type ButtonProps = { label?: string; onPress?: () => Promise<void>; children?: ReactNode };
function press(node: ReactNode, label: string): (() => Promise<void>) | undefined {
  if (Array.isArray(node)) return node.map((child) => press(child, label)).find(Boolean);
  if (!isValidElement<ButtonProps>(node)) return;
  return node.props.label === label ? node.props.onPress : press(node.props.children, label);
}
beforeEach(() => {
  vi.clearAllMocks();
  storeAppleAuthorization.mockResolvedValue(undefined);
});

it.each(["Continue with Google", "Continue with Apple"])("%s opens the app and says what else the sign-in ended", async (label) => {
  const signIn = press(SocialAuthButtons({}), label)!;
  social.mockResolvedValue({ data: { token: "session" }, error: null });
  await signIn();
  expect(replace).toHaveBeenLastCalledWith("/(tabs)");
  expect(alert).not.toHaveBeenCalled();

  social.mockResolvedValue({ data: { token: "session", signInsEnded: "password" }, error: null });
  await signIn();
  expect(replace).toHaveBeenCalledTimes(2);
  expect(alert).toHaveBeenCalledExactlyOnceWith("Your passphrase was removed", expect.any(String));
});

it("hands Apple's code to the server after a sign-in, and a refusal changes nothing", async () => {
  const signIn = press(SocialAuthButtons({}), "Continue with Apple")!;
  // React Native's global, which the refused sign-in is told through.
  vi.stubGlobal("alert", alert);
  social.mockResolvedValue({ data: null, error: { message: "refused" } });
  await signIn();
  expect(storeAppleAuthorization).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
  alert.mockClear();

  social.mockResolvedValue({ data: { token: "session" }, error: null });
  storeAppleAuthorization.mockRejectedValue(new Error("no such route"));
  await signIn();
  expect(storeAppleAuthorization).toHaveBeenCalledExactlyOnceWith("code");
  expect(replace).toHaveBeenCalledExactlyOnceWith("/(tabs)");
  expect(alert).not.toHaveBeenCalled();
});
