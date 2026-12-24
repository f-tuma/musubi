import { beforeEach, expect, it, vi } from "vitest";

const { alert } = vi.hoisted(() => ({ alert: vi.fn() }));
vi.mock("react-native", () => ({ Alert: { alert } }));
vi.mock("@/lib/serverDiagnostics", () => ({ diagnosticFetchFor: vi.fn() }));
const { alertNotAllowedCalendars, alertUnreadCalendars } = await import("./caldavUnread");

type Button = { text: string; onPress?: () => void };
const account = {
  id: "account-1",
  readCalendars: 2,
  unreadCalendars: [
    { name: "Work", code: "not_allowed" as const, reason: "Musubi is not allowed to read it." },
    { name: "Team", code: "unavailable" as const, reason: "The server is unavailable. Try again later." },
  ],
};
const tryAgain = () => (alert.mock.lastCall![2] as Button[]).find((button) => button.text === "Try again")!.onPress!();

beforeEach(() => alert.mockReset());

it("names each unread calendar and reads the account again until nothing is left", async () => {
  const team = { ...account, readCalendars: 3, unreadCalendars: [account.unreadCalendars[1]!] };
  const readAgain = vi.fn()
    .mockRejectedValueOnce(new Error("Musubi can no longer read the calendar “Work”."))
    .mockResolvedValueOnce(team)
    .mockResolvedValue(undefined);
  alertUnreadCalendars(account, readAgain);
  expect(alert).toHaveBeenLastCalledWith(
    "2 calendars could not be read",
    "Work: Musubi is not allowed to read it.\nTeam: The server is unavailable. Try again later.",
    expect.anything(),
  );
  expect((alert.mock.lastCall![2] as Button[]).map((button) => button.text)).toEqual(["Later", "Try again"]);

  tryAgain();
  await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
  expect(alert).toHaveBeenLastCalledWith("The calendars could not be read", "Musubi can no longer read the calendar “Work”.", expect.anything());

  // A read that leaves a calendar unread names it again instead of claiming success.
  tryAgain();
  await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(3));
  expect(alert).toHaveBeenLastCalledWith("1 calendar could not be read", "Team: The server is unavailable. Try again later.", expect.anything());

  tryAgain();
  await vi.waitFor(() => expect(readAgain).toHaveBeenCalledTimes(3));
  expect(alert).toHaveBeenCalledTimes(3);
});

it("tells apart an account none of whose calendars could be read", () => {
  alertUnreadCalendars({ ...account, readCalendars: 0 }, vi.fn());
  expect(alert.mock.lastCall![0]).toBe("No calendar could be read");
});

it("a failed connect that names only calendars Musubi may not read offers no Try again", () => {
  alertUnreadCalendars({ ...account, unreadCalendars: [account.unreadCalendars[0]!] }, vi.fn());
  expect(alert).toHaveBeenLastCalledWith("Musubi may not read 1 calendar", "Work", [{ text: "OK" }]);
});

it("names calendars Musubi may not read without offering Try again", () => {
  alertNotAllowedCalendars({ ...account, unreadCalendars: [account.unreadCalendars[0]!] });
  expect(alert).toHaveBeenLastCalledWith("Musubi may not read 1 calendar", "Work", [{ text: "OK" }]);
});

it("names what Try again leaves calendar by calendar: one Musubi may not read stays only as information", async () => {
  const work = { ...account, readCalendars: 3, unreadCalendars: [account.unreadCalendars[0]!] };
  alertUnreadCalendars(account, vi.fn().mockResolvedValue(work));
  tryAgain();
  await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
  expect(alert).toHaveBeenLastCalledWith("Musubi may not read 1 calendar", "Work", [{ text: "OK" }]);
});
