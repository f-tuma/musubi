import { beforeEach, expect, it, vi } from "vitest";
import { serializeEventRefresh } from "@/lib/eventSync";
import { useConnectToEventStream } from "./useEventsStream";
import { useEventsStore } from "@/store/useEventsStore";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useUpdateRequiredStore } from "@/store/useUpdateRequiredStore";
import { cacheUpsertEvents } from "@/services/eventsCache";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION } from "@musubi/types";

const h = vi.hoisted(() => ({
  effects: [] as { run: () => undefined | (() => void); deps?: readonly unknown[] }[],
  refs: [] as { current: unknown }[], refIndex: 0,
  apiUrl: "https://old.example.test", authClient: undefined as undefined | { getSession: ReturnType<typeof vi.fn>; useSession: ReturnType<typeof vi.fn> },
  streams: [] as { url: string; options: { headers: Record<string, string> }; close: ReturnType<typeof vi.fn>; open: () => void; emit: (type: string, event: unknown) => void }[],
  expired: vi.fn(), session: vi.fn(), asked: vi.fn(), refresh: vi.fn(), network: undefined as undefined | ((value: { isConnected: boolean }) => void),
  atStart: vi.fn(async () => ({ isConnected: true })), reconnected: vi.fn(),
  appState: undefined as undefined | ((state: string) => void), currentState: "active",
}));
vi.mock("react-native", () => ({ AppState: { get currentState() { return h.currentState; }, addEventListener: (_: string, callback: typeof h.appState) => { h.appState = callback; return { remove: () => { h.appState = undefined; } }; } } }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect: (run: () => undefined | (() => void), deps?: readonly unknown[]) => { h.effects.push({ run, deps }); },
  useRef: (current: unknown) => {
    const index = h.refIndex++;
    return h.refs[index] ??= { current };
  },
}));
vi.mock("react-native-sse", () => ({ default: class {
  listeners = new Map<string, (event: unknown) => void>();
  close = vi.fn();
  constructor(public url: string, public options: { headers: Record<string, string> }) { h.streams.push(this); }
  addEventListener(type: string, listener: (event: unknown) => void) { this.listeners.set(type, listener); }
  open() {}
  _handleEvent() {}
  emit(type: string, event: unknown) { this.listeners.get(type)?.(event); }
} }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: h.expired }));
vi.mock("expo-network", () => ({ addNetworkStateListener: (callback: typeof h.network) => { h.network = callback; return { remove: vi.fn() }; }, getNetworkStateAsync: h.atStart }));
vi.mock("@/services/changes", () => ({ reconnectChanges: h.reconnected }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: h.apiUrl, authClient: h.authClient }) }));
vi.mock("@/hooks/useRefreshData", () => ({ useRefreshData: () => h.refresh }));
vi.mock("@/store/useEventsStore", async original => {
  const actual = await original<typeof import("@/store/useEventsStore")>();
  return { ...actual, useEventsStore: Object.assign(() => actual.useEventsStore.getState(), actual.useEventsStore) };
});
vi.mock("@/store/useCalendarsStore", async original => {
  const actual = await original<typeof import("@/store/useCalendarsStore")>();
  return { ...actual, useCalendarsStore: Object.assign(() => actual.useCalendarsStore.getState(), actual.useCalendarsStore) };
});
vi.mock("@/store/useAttendeesStore", () => ({ useAttendeesStore: () => vi.fn() }));
vi.mock("@/services/eventsCache", () => ({ cacheUpsertEvents: vi.fn().mockResolvedValue(undefined), cacheDeleteEvents: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/notifications", () => ({ cancelEventNotification: vi.fn().mockResolvedValue(undefined), syncScheduledReminders: vi.fn().mockResolvedValue(undefined) }));

function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
function RenderHook() { useConnectToEventStream(); }
function render() { h.effects = []; h.refIndex = 0; RenderHook(); return h.effects; }
function mountedHook() {
  let effects = render();
  const cleanups = effects.map(effect => effect.run());
  return {
    unmount: () => cleanups.forEach(cleanup => cleanup?.()),
    rerender: () => {
      const next = render();
      next.forEach((effect, index) => {
        const previous = effects[index].deps;
        if (!effect.deps || !previous || effect.deps.length !== previous.length || effect.deps.some((value, i) => !Object.is(value, previous[i]))) {
          cleanups[index]?.();
          cleanups[index] = effect.run();
        }
      });
      effects = next;
    },
  };
}
function mount() { return mountedHook().unmount; }
const event = { id: "event-a", revision: 1, title: "Account A private", calendars: ["calendar-a"], start: "2026-10-05T12:00:00Z", end: "2026-10-05T13:00:00Z" };
function frame() { h.streams[0].emit("message", { data: JSON.stringify({ type: "event_created", payload: event }) }); }

beforeEach(async () => {
  await serializeEventRefresh(async () => undefined);
  h.effects = []; h.refs = []; h.refIndex = 0; h.streams = []; h.network = undefined; h.currentState = "active";
  useUpdateRequiredStore.setState({ required: null });
  h.apiUrl = "https://old.example.test"; h.authClient = { getSession: h.asked, useSession: h.session };
  vi.clearAllMocks();
  h.session.mockReturnValue({ data: { session: { token: "synthetic-session" } } });
  h.refresh.mockResolvedValue(undefined);
  useEventsStore.getState().resetEvents();
  useCalendarsStore.getState().loadCalendars([]);
});

it("keeps current-session frames ordered and advertises the release version", async () => {
  const wait = deferred(); const blocked = serializeEventRefresh(() => wait.promise);
  const unmount = mount(); await settle(); frame();
  expect(h.streams[0].options.headers[CLIENT_VERSION_HEADER]).toBe(PRODUCT_VERSION);
  expect(useEventsStore.getState().events).toEqual([]);
  wait.resolve(); await blocked; await serializeEventRefresh(async () => undefined);
  expect(useEventsStore.getState().events.map(value => value.title)).toEqual([event.title]);
  expect(cacheUpsertEvents).toHaveBeenCalledOnce();
  unmount();
});

it.each(["account-reset", "unmount"])("drops a queued old-session frame after %s without repopulating store or cache", async boundary => {
  const wait = deferred(); const blocked = serializeEventRefresh(() => wait.promise);
  const unmount = mount(); await settle(); frame();
  if (boundary === "account-reset") useEventsStore.getState().resetEvents();
  else unmount();
  wait.resolve(); await blocked; await serializeEventRefresh(async () => undefined);
  expect(useEventsStore.getState().events).toEqual([]);
  expect(cacheUpsertEvents).not.toHaveBeenCalled();
  if (boundary === "account-reset") unmount();
});

it("opens the stream of the stored session, and none without a session", () => {
  h.session.mockReturnValue({ data: null });
  const hook = mountedHook();
  expect(h.streams).toEqual([]);
  h.session.mockReturnValue({ data: { session: { token: "synthetic-session" } } });
  hook.rerender();
  expect(h.streams.map(stream => stream.options.headers.Authorization)).toEqual(["Bearer synthetic-session"]);
  hook.rerender();
  expect(h.streams).toHaveLength(1);
  hook.unmount();
  expect(h.streams[0].close).toHaveBeenCalledOnce();
});

const lost = { type: "error", xhrStatus: 0, xhrState: 4, message: "" };

it("opened without a network, keeps trying and reads everything once the server answers", () => {
  vi.useFakeTimers();
  try {
    const unmount = mount();
    h.streams[0].emit("error", lost);
    vi.advanceTimersByTime(4000);
    expect(h.streams).toHaveLength(2);
    h.streams[1].emit("error", lost);
    vi.advanceTimersByTime(8000);
    expect(h.streams).toHaveLength(3);
    expect(h.refresh).not.toHaveBeenCalled();
    h.streams[2].emit("open", {});
    expect(h.refresh).toHaveBeenCalledExactlyOnceWith({ providerSync: false, full: true });
    h.streams[2].emit("error", lost);
    unmount();
    vi.advanceTimersByTime(600_000);
    expect(h.streams).toHaveLength(3);
  } finally { vi.useRealTimers(); }
});

const online = () => { h.network!({ isConnected: false }); h.network!({ isConnected: true }); };
const change = (state: string) => { h.currentState = state; h.appState!(state); };
const foreground = () => { change("background"); change("active"); };

it.each([["network", online], ["foreground", foreground]])("tries at once after the return to the %s, and leaves an open stream alone", async (_, back) => {
  const unmount = mount(); await settle();
  h.streams[0].emit("error", lost);
  expect(h.streams).toHaveLength(1);
  back();
  expect(h.streams).toHaveLength(2);
  h.streams[1].emit("open", {});
  back();
  expect(h.streams).toHaveLength(2);
  expect(h.streams[1].close).not.toHaveBeenCalled();
  unmount();
});

it.each([
  ["left while it runs", "active"],
  ["started in the background", "background"],
])("lets the stream of an app %s be silent, and replaces it and catches up when the person is back", async (_, atStart) => {
  vi.useFakeTimers();
  try {
    h.currentState = atStart;
    const unmount = mount(); await settle();
    h.streams[0].emit("open", {});
    if (atStart === "active") change("background");
    vi.advanceTimersByTime(600_000);
    expect(h.streams).toHaveLength(1);
    expect(h.streams[0].close).not.toHaveBeenCalled();
    change("active");
    expect(h.streams).toHaveLength(2);
    expect(h.streams[0].close).toHaveBeenCalledOnce();
    expect(h.refresh).not.toHaveBeenCalled();
    h.streams[1].emit("open", {});
    expect(h.refresh).toHaveBeenCalledExactlyOnceWith({ providerSync: false, full: true });
    unmount();
    vi.advanceTimersByTime(600_000);
    expect(h.streams).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});

it("replaces a stream that went silent while the phone slept when the network is back", async () => {
  vi.useFakeTimers();
  try {
    const unmount = mount(); await settle();
    h.streams[0].emit("open", {});
    vi.setSystemTime(Date.now() + 600_000);
    online();
    expect(h.streams).toHaveLength(2);
    expect(h.streams[0].close).toHaveBeenCalledOnce();
    unmount();
  } finally { vi.useRealTimers(); }
});

it("shows the update screen after a 426 and never asks that server again", async () => {
  vi.useFakeTimers();
  try {
    const unmount = mount(); await settle();
    const body = JSON.stringify({ error: "ClientUpgradeRequired", minClientVersion: "9.8.7" });
    h.streams[0].emit("error", { type: "error", xhrStatus: 426, xhrState: 3, message: body.slice(0, 9) });
    expect(useUpdateRequiredStore.getState().required).toBeNull();
    h.streams[0].emit("error", { type: "error", xhrStatus: 426, xhrState: 4, message: body });
    expect(useUpdateRequiredStore.getState().required).toEqual({ apiUrl: h.apiUrl, minClientVersion: "9.8.7" });
    online(); foreground();
    vi.advanceTimersByTime(600_000);
    expect(h.streams).toHaveLength(1);
    expect(h.expired).not.toHaveBeenCalled();
    unmount();
  } finally { vi.useRealTimers(); }
});

it.each([
  ["lost while the app runs", true, [false, true], 1],
  ["missing at the start", false, [true], 1],
  ["never lost", true, [true, true], 0],
])("lets waiting changes go on after a network that was %s", async (_, atStart, states, times) => {
  h.atStart.mockResolvedValueOnce({ isConnected: atStart });
  const unmount = mount(); await settle();
  for (const isConnected of states) h.network!({ isConnected });
  await settle();
  expect(h.reconnected).toHaveBeenCalledTimes(times);
  expect(h.refresh).toHaveBeenCalledTimes(times);
  unmount();
});

it("does not let an old start state hide a network that is back already", async () => {
  const state = deferred<{ isConnected: boolean }>();
  h.atStart.mockReturnValueOnce(state.promise);
  const unmount = mount();
  h.network!({ isConnected: true });
  state.resolve({ isConnected: false }); await settle();
  h.network!({ isConnected: true });
  expect(h.reconnected).not.toHaveBeenCalled();
  unmount();
});

it("reads everything again when the stream is back, so a message a dead server never sent is not missed", async () => {
  const unmount = mount(); await settle();
  h.streams[0].emit("open", {}); await settle();
  expect(h.refresh).not.toHaveBeenCalled();
  h.streams[0].emit("error", lost); foreground(); h.streams[1].emit("open", {}); await settle();
  expect(h.refresh).toHaveBeenCalledExactlyOnceWith({ providerSync: false, full: true });
  unmount();
});

it.each([
  ["reads everything again when only the session token is new", false, 1],
  ["leaves the reading to a new sign-in", true, 0],
])("a stream that replaces another %s", async (_name, reset, times) => {
  const hook = mountedHook(); await settle();
  h.streams[0].emit("open", {}); await settle();
  if (reset) useEventsStore.getState().resetEvents();
  h.session.mockReturnValue({ data: { session: { token: "next-session" } } });
  hook.rerender();
  expect(h.streams[0].close).toHaveBeenCalledOnce();
  expect(h.streams[1].options.headers.Authorization).toBe("Bearer next-session");
  expect(h.refresh).not.toHaveBeenCalled();
  h.streams[1].emit("open", {}); await settle();
  expect(h.refresh.mock.calls).toEqual(Array(times).fill([{ providerSync: false, full: true }]));
  hook.unmount();
});

it("ignores old network and SSE callbacks after reset", async () => {
  const unmount = mount(); await settle();
  useEventsStore.getState().resetEvents();
  h.network!({ isConnected: false }); h.network!({ isConnected: true });
  h.streams[0].emit("open", {}); h.streams[0].emit("open", {}); frame();
  await settle(); await serializeEventRefresh(async () => undefined);
  expect(h.refresh).not.toHaveBeenCalled();
  expect(cacheUpsertEvents).not.toHaveBeenCalled();
  unmount();
});


it.each(["server", "auth-client"])("replaces the network listener for a new %s scope while tabs remain mounted", async boundary => {
  const hook = mountedHook(); await settle();
  const oldNetwork = h.network!;
  const oldStream = h.streams[0];
  useEventsStore.getState().resetEvents();
  if (boundary === "server") h.apiUrl = "https://new.example.test";
  h.authClient = { getSession: h.asked, useSession: h.session };
  hook.rerender(); await settle();

  oldNetwork({ isConnected: false }); oldNetwork({ isConnected: true });
  oldStream.emit("open", {}); oldStream.emit("open", {});
  expect(h.refresh).not.toHaveBeenCalled();
  expect(oldStream.close).toHaveBeenCalledOnce();
  expect(h.streams[1].url).toBe(`${h.apiUrl}/api/stream`);
  h.network!({ isConnected: false }); h.network!({ isConnected: true });
  await settle();
  expect(h.refresh).toHaveBeenCalledExactlyOnceWith({ providerSync: false, full: true });
  hook.unmount();
});

const refused = { type: "error", xhrStatus: 401, xhrState: 4, message: "" };

it("hands over to the sign-out when the refused stream's session is gone", async () => {
  const unmount = mount(); await settle();
  h.asked.mockResolvedValue({ data: null, error: null });
  h.streams[0].emit("error", refused); h.streams[0].emit("error", refused); await settle();
  expect(h.expired).toHaveBeenCalledOnce();
  expect(h.streams).toHaveLength(1);
  unmount();
});

it.each([
  ["another failure", { type: "error", xhrStatus: 503, xhrState: 4, message: "" }, { data: null, error: null }],
  ["no answer about the session", refused, { data: null, error: { status: 0 } }],
  ["a refusal of a session that goes on", refused, { data: { session: { token: "synthetic-session" } }, error: null }],
])("stays signed in after %s", async (_name, failure, session) => {
  const unmount = mount(); await settle();
  h.asked.mockResolvedValue(session);
  h.streams[0].emit("error", failure); await settle();
  expect(h.expired).not.toHaveBeenCalled();
  foreground();
  expect(h.streams.at(-1)!.options.headers.Authorization).toBe("Bearer synthetic-session");
  expect(h.streams).toHaveLength(2);
  unmount();
});

it("never offers the token of a replaced session again", async () => {
  vi.useFakeTimers();
  try {
    const unmount = mount(); await settle();
    h.asked.mockResolvedValue({ data: { session: { token: "next-session" } }, error: null });
    h.streams[0].emit("error", refused); await settle();
    h.streams[1].emit("open", {});
    // Longer than any pause of the refused stream, and shorter than a silence.
    vi.advanceTimersByTime(60_000);
    expect(h.streams.map(stream => stream.options.headers.Authorization)).toEqual(["Bearer synthetic-session", "Bearer next-session"]);
    unmount();
  } finally { vi.useRealTimers(); }
});

it.each([1, 2])("goes on with the session that replaced the refused one and catches up, over %i new streams", async (replacements) => {
  const hook = mountedHook(); await settle();
  h.asked.mockResolvedValue({ data: { session: { token: "next-session" } }, error: null });
  h.streams[0].emit("error", refused); await settle();
  // The stored session changes with the answer, and that replaces the stream too.
  if (replacements === 2) {
    h.session.mockReturnValue({ data: { session: { token: "next-session" } } });
    hook.rerender();
  }
  expect(h.streams).toHaveLength(1 + replacements);
  const last = h.streams.at(-1)!;
  h.streams.slice(0, -1).forEach(stream => expect(stream.close).toHaveBeenCalled());
  expect(last.options.headers.Authorization).toBe("Bearer next-session");
  last.emit("open", {}); await settle();
  expect(h.refresh).toHaveBeenCalledExactlyOnceWith({ providerSync: false, full: true });
  expect(h.expired).not.toHaveBeenCalled();
  hook.unmount();
});
