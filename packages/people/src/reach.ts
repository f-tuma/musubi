import type { Address, ContactCard, EmailAddress, Phone } from "./contact";

/** The kinds the form offers. Anything else a card says is kept as its own text. */
export type ReachKind = "mobile" | "home" | "work" | "other" | { text: string };

export function reachKind(item: { label?: string; contexts?: string[]; features?: string[] }): ReachKind {
  if (item.label?.trim()) return { text: item.label.trim() };
  if (item.features?.includes("fax")) return { text: "fax" };
  if (item.contexts?.includes("work")) return "work";
  if (item.features?.includes("cell")) return "mobile";
  if (item.contexts?.includes("private")) return "home";
  return "other";
}

/** What a kind is in a card. One member at a time: Google stores no label beside a type. */
export function kindMembers(kind: ReachKind): { label?: string; contexts?: string[]; features?: string[] } {
  if (typeof kind === "object") return { label: kind.text };
  if (kind === "mobile") return { features: ["cell"] };
  if (kind === "home") return { contexts: ["private"] };
  if (kind === "work") return { contexts: ["work"] };
  return {};
}

const byPreference = <Item extends { pref?: number }>(items: readonly Item[]) =>
  [...items].sort((a, b) => (a.pref ?? 101) - (b.pref ?? 101));

/** The number Call dials: the preferred one, else a mobile, else the first. A fax is never called. */
export function mainPhone(card: ContactCard): Phone | undefined {
  const phones = byPreference((card.phones ?? []).filter(phone => !phone.features?.includes("fax") && dialled(phone.number)));
  return phones[0]?.pref ? phones[0] : phones.find(phone => phone.features?.includes("cell")) ?? phones[0];
}

/** The address Write and an invitation use. */
export function mainEmail(card: ContactCard): EmailAddress | undefined {
  return byPreference((card.emails ?? []).filter(email => isEmail(email.address)))[0];
}

export const isEmail = (address: string) => /^[^\s@]+@[^\s@]+$/.test(address.trim());

const dialled = (number: string) => number.replace(/^tel:/i, "").replace(/;.*$/, "").replace(/[^\d+*#,]/g, "");

export const phoneURL = (number: string) => `tel:${encodeURIComponent(dialled(number)).replace(/%2B/g, "+").replace(/%2C/g, ",")}`;

export const mailURL = (addresses: readonly string[]) =>
  `mailto:${addresses.map(address => encodeURIComponent(address.trim()).replace(/%40/g, "@")).join(",")}`;

/** How two ways to write one e-mail address compare. */
export const emailKey = (address: string) => address.trim().toLowerCase();

/** How two ways to write one number compare: with the country code or without, null for a short number or an extension. */
export function phoneKey(number: string): string | null {
  const digits = dialled(number).split(",")[0]!.replace(/\D/g, "");
  return digits.length < 7 ? null : digits.slice(-9);
}

const ADDRESS_LINES = ["street", "locality", "region", "country"] as const;

/** An address on one line. */
export function addressLine(address: Address): string {
  const line = (value: string | undefined) => value?.split(/\s*\n\s*/).filter(Boolean).join(", ").trim();
  const composed = ADDRESS_LINES.map(part =>
    part === "locality" ? [line(address.postcode), line(address.locality)].filter(Boolean).join(" ") : line(address[part]));
  return composed.filter(Boolean).join(", ") || line(address.full) || "";
}

/** The card's photo when it is a link. An embedded one has no bytes here, so the initials stand in for it. */
export function photoURL(card: ContactCard): string | null {
  const photo = byPreference(card.photos ?? []).find(item => item.source === "uri" && /^https:/i.test(item.uri));
  return photo?.source === "uri" ? photo.uri : null;
}

export const birthday = (card: ContactCard) => {
  const date = card.anniversaries?.find(item => item.kind === "birth")?.date;
  return date?.month && date.day ? { ...date, month: date.month, day: date.day } : null;
};
