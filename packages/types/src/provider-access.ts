/**
 * What a server says happened to its access at a provider when an account was
 * deleted or a provider account disconnected, and where a person removes that
 * access themselves when the server could not.
 */

export const PROVIDER_ACCESS_OUTCOMES = [
  "withdrawn",
  "already_invalid",
  "failed",
  "shared",
  "reconnected",
  "no_token",
  "not_supported",
] as const;
export type ProviderAccessOutcome = (typeof PROVIDER_ACCESS_OUTCOMES)[number];

const PROVIDER_ACCESS_PAGES = {
  google: { name: "Google", links: [{ href: "https://myaccount.google.com/permissions", label: "Remove at Google" }] },
  microsoft: {
    name: "Microsoft",
    links: [
      { href: "https://account.live.com/consent/Manage", label: "Personal account" },
      { href: "https://myapps.microsoft.com", label: "Work or school" },
    ],
  },
} as const;

export type ProviderAccessLeft = (typeof PROVIDER_ACCESS_PAGES)[keyof typeof PROVIDER_ACCESS_PAGES];

// The provider confirmed the end of the access, or the same account was
// connected again on purpose: nothing to tell the person.
const NOTHING_TO_TELL = new Set<string>(["withdrawn", "already_invalid", "reconnected"]);

/**
 * After a disconnect: the provider where Musubi still has access, if the
 * server says so. Disconnecting removes the account from Musubi; the grant at
 * the provider ends only when the provider confirmed it. An answer that cannot
 * be read, such as the plain text of an older server, yields nothing.
 */
export function providerAccessLeft(response: unknown): ProviderAccessLeft | undefined {
  const providers = (response as { providers?: unknown } | null | undefined)?.providers;
  if (!Array.isArray(providers)) return undefined;
  for (const entry of providers as ({ provider?: unknown; outcome?: unknown } | null)[]) {
    if (typeof entry?.outcome !== "string" || NOTHING_TO_TELL.has(entry.outcome)) continue;
    if (entry.provider === "google" || entry.provider === "microsoft") return PROVIDER_ACCESS_PAGES[entry.provider];
  }
  return undefined;
}
