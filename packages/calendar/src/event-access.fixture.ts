import type { CalendarRole } from "@musubi/types";

/** Where the event has its home: the row's calendar, nowhere, or a calendar the person is not in. */
export type EventHome = "here" | "none" | "elsewhere";
type Provider = "google" | "microsoft" | "caldav";
type Allowed = { edit: Record<EventHome, boolean>; editOwnWithoutHome: boolean; remove: boolean };
export type EventAccessRow = {
  role: CalendarRole;
  /** The connected account behind the calendar; null for a calendar kept by Musubi. */
  account: { provider: Provider; owner: "me" | "other"; connected: boolean } | null;
  server: Allowed;
  client: Allowed;
  /** Why the client answers differently. Every other row must be equal. */
  differs?: string;
};

const EDITS: Allowed = { edit: { here: true, none: true, elsewhere: false }, editOwnWithoutHome: true, remove: true };
const READS: Allowed = { edit: { here: false, none: false, elsewhere: false }, editOwnWithoutHome: true, remove: false };
/** The account owner may try the write, and the provider decides. */
const TRIES: Allowed = { edit: { here: true, none: false, elsewhere: false }, editOwnWithoutHome: true, remove: true };

const PROVIDERS = ["google", "microsoft", "caldav"] as const;
const same = (role: CalendarRole, account: EventAccessRow["account"], allowed: Allowed): EventAccessRow => ({ role, account, server: allowed, client: allowed });

export const eventAccessRows: EventAccessRow[] = [
  same("owner", null, EDITS),
  same("editor", null, EDITS),
  same("viewer", null, READS),
  ...PROVIDERS.flatMap((provider): EventAccessRow[] => [
    same("owner", { provider, owner: "me", connected: true }, EDITS),
    same("editor", { provider, owner: "me", connected: true }, EDITS),
    {
      role: "viewer", account: { provider, owner: "me", connected: true }, server: TRIES, client: READS,
      differs: "the provider reports the person's own calendar as read-only, so clients keep it read-only until discovery reports write access",
    },
    same("viewer", { provider, owner: "me", connected: false }, READS),
    same("owner", { provider, owner: "other", connected: true }, EDITS),
    same("editor", { provider, owner: "other", connected: true }, EDITS),
    same("viewer", { provider, owner: "other", connected: true }, READS),
  ]),
];

export const eventAccessRowName = ({ role, account }: EventAccessRow) =>
  `${role} of ${account ? `a ${account.provider} calendar, ${account.connected ? "" : "dis"}connected account of ${account.owner}` : "a Musubi calendar"}`;
