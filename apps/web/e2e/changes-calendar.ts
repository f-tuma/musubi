/** A signed-in person with one calendar and one saved event, for tests of changes. */
export const pageID = "11111111-1111-4111-8111-111111111111";
export const calendarID = "00000000-0000-4000-8000-000000000601";
export const stamp = "2026-07-06T06:00:00.000Z";
export const user = "changes-user";
export const saved = {
  id: "review", title: "Design review", start: "2026-07-08T09:00:00.000Z", end: "2026-07-08T10:00:00.000Z", revision: 1, calendars: [calendarID],
  originCalendarID: calendarID, creatorID: user, color: "#b3492f", isAllDay: false, isCanceled: false, hasAttendees: false,
  organizer: "changes@example.invalid", recurrence: null,
};
export type Saved = Omit<typeof saved, "recurrence"> & { recurrence: string | null };

const settings = { dateFormat: "dmy", defaultCalendarView: "week", notificationsOnByDefault: false, onboarded: true, theme: "light", timeFormat: "24h", weekStartsOn: "monday" };
/** What the server says to every read but that of the events. */
export const signedInAnswers: [string, unknown][] = [
  ["**/api/auth/get-session", { session: { id: "changes-session", userId: user, createdAt: stamp, updatedAt: stamp, expiresAt: "2030-01-01T00:00:00Z", token: "fixture" }, user: { id: user, name: "Changes", email: "changes@example.invalid", emailVerified: true, createdAt: stamp, updatedAt: stamp, image: null } }],
  ["**/api/v1/calendars", [{ id: calendarID, name: "Personal", color: "#b3492f", creatorID: user, members: [], role: "owner", isDefault: true }]],
  ["**/api/v1/pages", [{ id: pageID, name: "My calendar", position: 0, revision: 1, isDefault: true, createdAt: stamp, updatedAt: stamp, config: { schemaVersion: 1, calendarVisibility: { hiddenCalendarIds: [], mode: "all" }, filters: [], view: { configVersion: 1, id: "week" } } }]],
  ["**/api/v1/users/settings", settings],
  ["**/api/v1/users/settings/document", { revision: 1, updatedAt: stamp, value: settings }],
  ["**/api/v1/tasks", { tasks: [] }],
  ["**/api/v1/event-deliveries", { items: [], nextCursor: null }],
  ["**/api/v1/announcements", { announcements: [], isAdmin: false }],
  ["**/api/v1/server", { email: true, pushPublicKey: null, socials: [], socialsWeb: [], syncProviders: [] }],
  ["**/api/v1/reminders", { calendars: {}, default: { allDay: null, minutesBefore: null }, events: {} }],
];
