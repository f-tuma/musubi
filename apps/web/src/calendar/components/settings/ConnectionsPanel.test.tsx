import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "~/components/ui/tooltip";
import type * as Connections from "~/calendar/connections";
import { ConnectionsPanel } from "./ConnectionsPanel";

const { checkCaldavUnread, connectCaldav, disconnectAccount, linkSocial, refreshConnectedCalendars } = vi.hoisted(() => ({ checkCaldavUnread: vi.fn(), connectCaldav: vi.fn(), disconnectAccount: vi.fn(), linkSocial: vi.fn(), refreshConnectedCalendars: vi.fn() }));
vi.mock("~/auth/auth-client", () => ({ authClient: { linkSocial } }));
vi.mock("~/calendar/connections", async (original) => ({
  ...await original<typeof Connections>(),
  useConnections: () => ({ checkCaldavUnread, connectCaldav, disconnectAccount, refreshConnectedCalendars, refreshing: false, capabilities: { data: { syncProviders: ["google", "microsoft", "caldav"] } } }),
}));
vi.mock("~/calendar/federated-workspace", () => ({ useFederatedWorkspace: () => ({ data: { servers: [] } }) }));
beforeEach(() => { linkSocial.mockReset().mockResolvedValue({}); refreshConnectedCalendars.mockReset().mockResolvedValue(undefined); checkCaldavUnread.mockReset().mockResolvedValue({ left: undefined }); window.sessionStorage.clear(); });

function mount(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><TooltipProvider>{element}</TooltipProvider></QueryClientProvider>);
}

it.each([["google", false], ["microsoft", false], ["google", true], ["microsoft", true]] as const)("ConnectionsPanel always includes Tasks access to %s; reconnect=%s", async (provider, reconnect) => {
  mount(<ConnectionsPanel calendars={reconnect ? [{ id: "tasks", name: "Tasks", color: "#7A8BA3", creatorID: "owner", role: "owner", members: [], accountId: "account", provider, supportsTasks: true, supportsEvents: false, syncStatus: "reconnect_required" }] : []} onNotice={vi.fn()} userId="owner" />);
  expect(screen.queryByRole("checkbox", { name: "Include Tasks" })).toBeNull();
  const button = screen.getByRole("button", { name: reconnect ? "Reconnect" : provider === "google" ? "Google Calendar" : "Outlook" });
  const tasks = provider === "google" ? "https://www.googleapis.com/auth/tasks" : "Tasks.ReadWrite";
  fireEvent.click(button);
  await waitFor(() => expect(linkSocial).toHaveBeenCalledTimes(1));
  const options = linkSocial.mock.lastCall![0];
  expect(options.provider).toBe(provider);
  expect(options.callbackURL).toBe(window.location.href);
  expect(options.scopes.includes(tasks)).toBe(true);
  expect(options.scopes).toContain(provider === "google" ? "https://www.googleapis.com/auth/calendar.events" : "Calendars.ReadWrite");
  expect(window.sessionStorage.getItem("musubi:linking-provider")).toBe(provider);
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
});

it("refresh remains reachable without event mirrors and reports a failed discovery", async () => {
  let reject!: (error: Error) => void;
  refreshConnectedCalendars.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
  const onNotice = vi.fn();
  mount(<ConnectionsPanel calendars={[]} onNotice={onNotice} userId="owner" />);
  const refresh = screen.getByRole("button", { name: "Refresh connected calendars" });
  fireEvent.click(refresh);
  await waitFor(() => expect(refresh.hasAttribute("disabled")).toBe(true));
  fireEvent.click(refresh);
  expect(refreshConnectedCalendars).toHaveBeenCalledTimes(1);
  reject(new Error("Provider unavailable"));
  expect((await screen.findByRole("alert")).textContent).toContain("Provider unavailable");
  await waitFor(() => expect(refresh.hasAttribute("disabled")).toBe(false));
  expect(onNotice).not.toHaveBeenCalled();
  refreshConnectedCalendars.mockResolvedValue(undefined);
  fireEvent.click(refresh);
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith("Connected calendars refreshed."));
});

it.each([
  [{ providers: [{ provider: "google", outcome: "failed" }] }, "Musubi still has access at Google", ["https://myaccount.google.com/permissions"]],
  [{ providers: [{ provider: "google", outcome: "shared" }] }, "Musubi still has access at Google", ["https://myaccount.google.com/permissions"]],
  [{ providers: [{ provider: "google", outcome: "withdrawn" }] }, undefined, []],
  [{ providers: [{ provider: "google", outcome: "reconnected" }] }, undefined, []],
  // An older server answers with plain text.
  ["OK", undefined, []],
] as const)("a disconnect says when the access stayed at the provider: %j", async (answer, status, hrefs) => {
  disconnectAccount.mockReset().mockResolvedValue(answer);
  const onNotice = vi.fn();
  const calendar = { id: "work", name: "Work", color: "#7A8BA3", creatorID: "owner", role: "owner", members: [], accountId: "account-1", accountLabel: "me@example.test", provider: "google" };
  mount(<ConnectionsPanel calendars={[calendar] as never} onNotice={onNotice} userId="owner" />);
  fireEvent.click(screen.getByRole("button", { name: "Disconnect me@example.test" }));
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith("me@example.test disconnected."));
  expect(disconnectAccount).toHaveBeenCalledWith({ accountId: "account-1", provider: "google" });
  const row = screen.queryByText(/Musubi still has access/);
  expect(row?.textContent).toBe(status);
  expect(screen.queryAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(hrefs);
});

it("a connected CalDAV account names the calendars it could not read, and reads them again", async () => {
  const onNotice = vi.fn();
  const calendar = { id: "home", name: "Home", color: "#7A8BA3", creatorID: "owner", role: "owner", members: [], accountId: "account-1", accountLabel: "me@icloud.com", provider: "caldav" };
  mount(<ConnectionsPanel calendars={[calendar] as never} onNotice={onNotice} userId="owner" />);
  const connect = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Apple / iCloud" }));
    fireEvent.change(await screen.findByPlaceholderText("name@icloud.com"), { target: { value: "me@icloud.com" } });
    fireEvent.change(screen.getByPlaceholderText("Password"), { target: { value: "app-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  };

  // Wrong credentials keep the form open with the server's words.
  connectCaldav.mockReset().mockRejectedValue(new Error("Could not connect to CalDAV server — check URL and credentials."));
  await connect();
  expect((await screen.findByRole("alert")).textContent).toContain("check URL and credentials");
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // A failed connect that names only a calendar Musubi may not read offers no Try again.
  connectCaldav.mockReset().mockResolvedValue({
    connectedAccount: { id: "account-1", readCalendars: 1, unreadCalendars: [{ name: "Work", code: "not_allowed", reason: "Musubi is not allowed to read it." }] },
  });
  await connect();
  await waitFor(() => expect(screen.getByRole("group", { name: "Calendars of me@icloud.com not read" }).textContent).toContain("Musubi may not read 1 calendar"));
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

  connectCaldav.mockReset().mockResolvedValue({
    connectedAccount: { id: "account-1", readCalendars: 1, unreadCalendars: [{ name: "Work", code: "failed", reason: "Musubi could not read it." }] },
  });
  await connect();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const group = screen.getByRole("group", { name: "Calendars of me@icloud.com not read" });
  expect(group.textContent).toContain("1 calendar could not be read");
  expect(group.textContent).toContain("Work");
  expect(group.textContent).toContain("Musubi could not read it.");
  expect(onNotice).not.toHaveBeenCalledWith("Calendar connected.");

  // A failed retry keeps the list, says why and gives focus back to the button.
  checkCaldavUnread.mockRejectedValueOnce(new Error("Musubi can no longer read the calendar “Work”."));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect((await screen.findByRole("alert")).textContent).toContain("can no longer read");
  expect(screen.getByRole("group", { name: "Calendars of me@icloud.com not read" })).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Try again" })));

  // A read that leaves a calendar unread keeps it listed and claims nothing.
  checkCaldavUnread.mockImplementationOnce(async (account) => ({ left: account }));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(checkCaldavUnread).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Try again" })));
  expect(screen.getByRole("group", { name: "Calendars of me@icloud.com not read" }).textContent).toContain("Work");
  expect(onNotice).not.toHaveBeenCalledWith("All calendars read.");

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith("All calendars read."));
  expect(checkCaldavUnread).toHaveBeenLastCalledWith({ id: "account-1", readCalendars: 1, unreadCalendars: [{ name: "Work", code: "failed", reason: "Musubi could not read it." }] });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refresh connected calendars" })));
  expect(screen.queryByRole("group", { name: "Calendars of me@icloud.com not read" })).toBeNull();
});

it("each CalDAV account keeps its own list until a read of it, a disconnect or a refresh says otherwise", async () => {
  const onNotice = vi.fn();
  const of = (accountId: string, accountLabel: string) => ({ id: accountId, name: "Home", color: "#7A8BA3", creatorID: "owner", role: "owner", members: [], accountId, accountLabel, provider: "caldav" });
  const calendars = [of("account-1", "one@example.test"), of("account-2", "two@example.test")] as never;
  const unread = (id: string, name: string) => ({ id, readCalendars: 1, unreadCalendars: [{ name, code: "failed", reason: "Musubi could not read it." }] });
  const view = mount(<ConnectionsPanel calendars={calendars} onNotice={onNotice} userId="lists-owner" />);
  const connect = async () => {
    fireEvent.click(screen.getByRole("button", { name: "CalDAV" }));
    fireEvent.change(await screen.findByPlaceholderText("https://caldav.example.com"), { target: { value: "https://dav.example.test" } });
    fireEvent.change(screen.getByPlaceholderText("Username"), { target: { value: "someone" } });
    fireEvent.change(screen.getByPlaceholderText("Password"), { target: { value: "password" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  };
  const group = (label: string) => screen.queryByRole("group", { name: `Calendars of ${label} not read` });

  connectCaldav.mockReset().mockResolvedValueOnce({ connectedAccount: unread("account-1", "Work") }).mockResolvedValueOnce({ connectedAccount: unread("account-2", "Team") });
  await connect();
  await connect();
  expect(group("one@example.test")?.textContent).toContain("Work");
  expect(group("two@example.test")?.textContent).toContain("Team");

  // An answer that names no account, as a pending connect, leaves both lists.
  connectCaldav.mockResolvedValueOnce({});
  await connect();
  expect(group("one@example.test")).toBeTruthy();
  expect(group("two@example.test")).toBeTruthy();

  // Closing settings does not lose them.
  view.unmount();
  mount(<ConnectionsPanel calendars={calendars} onNotice={onNotice} userId="lists-owner" />);
  expect(group("one@example.test")).toBeTruthy();

  // A refresh of every account reads each listed one again on its own.
  checkCaldavUnread.mockImplementation(async (account) => ({ left: account.id === "account-1" ? undefined : account }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh connected calendars" }));
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith("Connected calendars refreshed."));
  expect(refreshConnectedCalendars).toHaveBeenCalledWith();
  expect(checkCaldavUnread.mock.calls.map(([account]) => account.id)).toEqual(["account-1", "account-2"]);
  expect(group("one@example.test")).toBeNull();
  expect(group("two@example.test")?.textContent).toContain("Team");

  // Disconnecting the account removes its list.
  disconnectAccount.mockReset().mockResolvedValue("OK");
  fireEvent.click(screen.getByRole("button", { name: "Disconnect two@example.test" }));
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith("two@example.test disconnected."));
  expect(group("two@example.test")).toBeNull();
});

it("calendars Musubi may not read are named after a successful connect, without Try again", async () => {
  const onNotice = vi.fn();
  const calendar = { id: "home", name: "Home", color: "#7A8BA3", creatorID: "owner", role: "owner", members: [], accountId: "account-9", accountLabel: "busy@example.test", provider: "caldav" };
  mount(<ConnectionsPanel calendars={[calendar] as never} onNotice={onNotice} userId="not-allowed-owner" />);
  connectCaldav.mockReset().mockResolvedValue({
    notAllowed: { id: "account-9", readCalendars: 1, unreadCalendars: [{ name: "Team", code: "not_allowed", reason: "Musubi is not allowed to read it." }] },
  });
  fireEvent.click(screen.getByRole("button", { name: "CalDAV" }));
  fireEvent.change(await screen.findByPlaceholderText("https://caldav.example.com"), { target: { value: "https://dav.example.test" } });
  fireEvent.change(screen.getByPlaceholderText("Username"), { target: { value: "someone" } });
  fireEvent.change(screen.getByPlaceholderText("Password"), { target: { value: "password" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith("Calendar connected."));
  const group = screen.getByRole("group", { name: "Calendars of busy@example.test not read" });
  expect(group.textContent).toContain("Musubi may not read 1 calendar");
  expect(group.textContent).toContain("Team");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();

  // A refresh that fails still reads the listed account again; what it finds counts.
  refreshConnectedCalendars.mockRejectedValueOnce(new Error("Provider unavailable"));
  checkCaldavUnread.mockResolvedValueOnce({ left: undefined });
  fireEvent.click(screen.getByRole("button", { name: "Refresh connected calendars" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Provider unavailable");
  expect(checkCaldavUnread).toHaveBeenCalledWith({ id: "account-9", readCalendars: 1, unreadCalendars: [{ name: "Team", code: "not_allowed", reason: "Musubi is not allowed to read it." }] });
  expect(screen.queryByRole("group", { name: "Calendars of busy@example.test not read" })).toBeNull();
});

it.each(["failed first", "not allowed first"])("Try again judges each calendar on its own: %s", async (order) => {
  const onNotice = vi.fn();
  const calendar = { id: "home", name: "Home", color: "#7A8BA3", creatorID: "owner", role: "owner", members: [], accountId: "account-5", accountLabel: "mixed@example.test", provider: "caldav" };
  mount(<ConnectionsPanel calendars={[calendar] as never} onNotice={onNotice} userId={`mixed-${order}`} />);
  const failedOne = { name: "Work", code: "failed", reason: "Musubi could not read it." };
  const notAllowedOne = { name: "Team", code: "not_allowed", reason: "Musubi is not allowed to read it." };
  const answer = (unreadCalendars: { name: string; reason: string }[]) => ({ id: "account-5", readCalendars: 1, unreadCalendars });
  connectCaldav.mockReset().mockResolvedValue({ connectedAccount: answer([notAllowedOne, failedOne]) });
  fireEvent.click(screen.getByRole("button", { name: "CalDAV" }));
  fireEvent.change(await screen.findByPlaceholderText("https://caldav.example.com"), { target: { value: "https://dav.example.test" } });
  fireEvent.change(screen.getByPlaceholderText("Username"), { target: { value: "someone" } });
  fireEvent.change(screen.getByPlaceholderText("Password"), { target: { value: "password" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  const group = () => screen.queryByRole("group", { name: "Calendars of mixed@example.test not read" });
  await waitFor(() => expect(group()?.textContent).toContain("2 calendars could not be read"));

  if (order === "failed first") {
    // The failed one was repaired: the other stays, only as information.
    checkCaldavUnread.mockResolvedValueOnce({ left: answer([notAllowedOne]), failed: false });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(group()?.textContent).toContain("Musubi may not read 1 calendar"));
    expect(group()!.textContent).not.toContain("Work");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onNotice).not.toHaveBeenCalledWith("All calendars read.");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refresh connected calendars" })));
  } else {
    // Read access came back first: the failed one stays, with Try again and the answer.
    checkCaldavUnread.mockResolvedValueOnce({ left: answer([failedOne]), failed: true, error: new Error("Connected, but the calendar sync failed. Please retry.") });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("alert")).textContent).toContain("calendar sync failed");
    await waitFor(() => expect(group()?.textContent).toContain("1 calendar could not be read"));
    expect(group()!.textContent).not.toContain("Team");
    checkCaldavUnread.mockResolvedValueOnce({ left: undefined });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("All calendars read."));
    expect(group()).toBeNull();
  }
});
