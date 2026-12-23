import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "~/components/ui/tooltip";
import type * as Connections from "~/calendar/connections";
import { ConnectionsPanel } from "./ConnectionsPanel";

const { disconnectAccount, linkSocial, refreshConnectedCalendars } = vi.hoisted(() => ({ disconnectAccount: vi.fn(), linkSocial: vi.fn(), refreshConnectedCalendars: vi.fn() }));
vi.mock("~/auth/auth-client", () => ({ authClient: { linkSocial } }));
vi.mock("~/calendar/connections", async (original) => ({
  ...await original<typeof Connections>(),
  useConnections: () => ({ disconnectAccount, refreshConnectedCalendars, refreshing: false, capabilities: { data: { syncProviders: ["google", "microsoft"] } } }),
}));
vi.mock("~/calendar/federated-workspace", () => ({ useFederatedWorkspace: () => ({ data: { servers: [] } }) }));
beforeEach(() => { linkSocial.mockReset().mockResolvedValue({}); refreshConnectedCalendars.mockReset().mockResolvedValue(undefined); window.sessionStorage.clear(); });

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
