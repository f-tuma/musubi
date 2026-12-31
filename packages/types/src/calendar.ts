import { z } from "zod";
import { UserSchema } from "./user";
import { EventSchema } from "./event";

// The colours a calendar can be given, as stored and sent to providers. Other
// colours still arrive from providers and older versions; clients show those as
// the nearest of these (`nearestCalendarColor` in @musubi/design-system) and
// never write that back. Names are stable: they are what people and screen
// readers get instead of the hex.
export const MUSUBI_CALENDAR_COLORS = [
  { name: "sky", hex: "#88BDFE" },
  { name: "coral", hex: "#FE967D" },
  { name: "sun", hex: "#FFD249" },
  { name: "mint", hex: "#87DBB2" },
  { name: "orchid", hex: "#EAA2EA" },
  { name: "lime", hex: "#C5DD63" },
  { name: "aqua", hex: "#78D7E3" },
  { name: "rose", hex: "#FFA8C2" },
  { name: "apricot", hex: "#FFB364" },
  { name: "sand", hex: "#D5C4A2" },
] as const;

export type CalendarColorName = (typeof MUSUBI_CALENDAR_COLORS)[number]["name"];

export const DEFAULT_CALENDAR_COLOR = MUSUBI_CALENDAR_COLORS[0].hex;

/** The calendar every new account starts with. */
export const PERSONAL_CALENDAR_COLOR = MUSUBI_CALENDAR_COLORS[1].hex;

/** The six calendar shapes, in the order in which they are given out. */
export const CALENDAR_SHAPES = ["circle", "flower", "sun", "triangle", "square", "diamond"] as const;

export const CalendarShapeSchema = z.enum(CALENDAR_SHAPES);
export type CalendarShape = z.infer<typeof CalendarShapeSchema>;

export const CalendarSchema = z.object({
  id: z.string(),
  creatorID: z.string(),
  name: z.string(),
  color: z.string(),
  members: z.array(UserSchema),
  role: z.string().nullish(), // requesting user's role: owner | editor | viewer
  isDefault: z.boolean().nullish(), // auto-created personal calendar — no delete/transfer
  // external sync origin — null/absent for native Musubi calendars
  provider: z.string().nullish(),
  accountId: z.string().nullish(),
  accountLabel: z.string().nullish(),
  serverUrl: z.string().nullish(), // caldav only — icloud.com host = Apple Calendar
  syncStatus: z.enum(["active", "reconnect_required"]).nullish(),
  syncErrorCode: z.string().nullish(),
  // When this server last finished reading the calendar from its provider, for
  // the owner of the connected account only. Null: not read to the end yet.
  readAt: z.coerce.date().nullish(),
  providerDefaultCalendar: z.boolean().nullish(),
  supportsEvents: z.boolean().nullish(),
  supportsTasks: z.boolean().nullish(),
  supportsTaskLinks: z.boolean().nullish(), // safe maintenance of a canonical live task membership
  // The requesting person's own two choices. No other member sees them and no
  // provider gets them. They are missing in answers of servers from before them.
  // A null shape is not given out yet: a guest from another server has calendars
  // here and there, so only their client knows which shapes are taken.
  shape: CalendarShapeSchema.nullish(),
  takesMyTime: z.boolean().nullish(),
});

/** Changes only the caller's own choices, so any member may send it. */
export const PatchCalendarMembershipRequestSchema = z
  .object({ shape: CalendarShapeSchema.optional(), takesMyTime: z.boolean().optional() })
  .refine((body) => body.shape !== undefined || body.takesMyTime !== undefined, "Nothing to change.");
export type PatchCalendarMembershipRequest = z.infer<typeof PatchCalendarMembershipRequestSchema>;

export const CalendarMembershipSchema = z.object({
  id: z.string(),
  shape: CalendarShapeSchema.nullable(),
  takesMyTime: z.boolean(),
});
export type CalendarMembership = z.infer<typeof CalendarMembershipSchema>;

/**
 * Whether a calendar takes the time of a member who has not chosen: only their
 * own does. A calendar shared by another member, one shared to their provider
 * account and a subscribed one do not, even when they may write to it.
 */
export function takesMyTimeByDefault(member: { providerAccessRole: string | null; role: string }): boolean {
  return member.role === "owner" && member.providerAccessRole !== "writer";
}

/** Independent copies only require task creation. Live memberships additionally
 * require verified update/delete semantics for their provider. */
export function calendarSupportsTaskLinks(calendar: Pick<Calendar, "provider" | "supportsTasks" | "supportsTaskLinks">): boolean {
  return calendar.supportsTasks !== false && calendar.supportsTaskLinks !== false
    && (!calendar.provider || calendar.provider === "google" || calendar.provider === "caldav");
}

// Which icon/name to show for a calendar's sync origin ("apple" is caldav
// pointed at iCloud — same protocol, different branding).
export function providerFlavor(cal: Pick<Calendar, "provider" | "serverUrl">): string | null {
  if (cal.provider === "caldav" && cal.serverUrl?.includes("icloud.com")) return "apple";
  return cal.provider ?? null;
}

// Human name of the provider a calendar syncs from — for confirm dialogs etc.
export function providerDisplayName(cal: Pick<Calendar, "provider" | "serverUrl">): string {
  switch (providerFlavor(cal)) {
    case "apple": return "Apple Calendar";
    case "google": return "Google Calendar";
    case "microsoft": return "Outlook";
    // A federated calendar lives on another Musubi server, not a CalDAV host —
    // name the host when we have it so it doesn't read as an external provider.
    case "musubi": return cal.serverUrl
      ? cal.serverUrl.replace(/^https?:\/\//, "").replace(/[/:].*$/, "")
      : "another Musubi server";
    default: return "the CalDAV server";
  }
}

// Outlook calendars only accept 9 preset colors (Graph's `color` enum;
// `hexColor` is read-only, and Microsoft doesn't document the presets' hex
// values). These hexes are close visual matches used for the client swatches;
// the sync adapter maps ANY stored hex to the nearest preset, so exactness
// only affects looks, never correctness.
export const MICROSOFT_CALENDAR_COLORS: { name: string; hex: string }[] = [
  { name: "lightBlue", hex: "#71B2E7" },
  { name: "lightGreen", hex: "#6BB55C" },
  { name: "lightOrange", hex: "#F1975A" },
  { name: "lightGray", hex: "#9EA3A8" },
  { name: "lightYellow", hex: "#F3D654" },
  { name: "lightTeal", hex: "#4BB4B7" },
  { name: "lightPink", hex: "#E77FB1" },
  { name: "lightBrown", hex: "#A47762" },
  { name: "lightRed", hex: "#E06A6A" },
];

// Nearest preset by RGB distance — malformed input falls back to the first.
export function nearestMicrosoftCalendarColor(hex: string): { name: string; hex: string } {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return MICROSOFT_CALENDAR_COLORS[0];
  const v = parseInt(m[1], 16);
  const r = v >> 16, g = (v >> 8) & 0xff, b = v & 0xff;
  let best = MICROSOFT_CALENDAR_COLORS[0];
  let bestD = Infinity;
  for (const c of MICROSOFT_CALENDAR_COLORS) {
    const cv = parseInt(c.hex.slice(1), 16);
    const d = (r - (cv >> 16)) ** 2 + (g - ((cv >> 8) & 0xff)) ** 2 + (b - (cv & 0xff)) ** 2;
    if (d < bestD) { bestD = d; best = c; }
  }
  return best;
}

export type Calendar = z.infer<typeof CalendarSchema>;

export const CalendarWithEventsSchema = CalendarSchema.extend({
  events: z.array(EventSchema),
});

export type CalendarWithEvents = z.infer<typeof CalendarWithEventsSchema>;

export const CalendarInvitePreviewSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string(),
  members: z.array(UserSchema.pick({
    id: true,
    name: true,
    image: true,
  })),
  events: z.array(EventSchema.pick({
    id: true,
    title: true,
    color: true,
    start: true,
    end: true,
    isAllDay: true,
    recurrence: true,
  })),
});

export type CalendarInvitePreview = z.infer<typeof CalendarInvitePreviewSchema>;
