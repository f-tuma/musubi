/** Shared by so many people that the domain points to nobody. */
const COMMON_PROVIDERS = new Set([
  "aol.com", "centrum.cz", "email.cz", "fastmail.com", "gmail.com", "gmx.com", "gmx.de", "gmx.net", "googlemail.com",
  "hotmail.com", "icloud.com", "live.com", "mac.com", "me.com", "msn.com", "outlook.com", "post.cz", "privaterelay.appleid.com",
  "proton.me", "protonmail.com", "seznam.cz", "web.de", "yahoo.com",
]);

const masked = (text: string) => `${[...text][0] ?? ""}•••`;

/** Enough for its owner to know the address, and not to tell anybody else whose it is. */
export function maskedEmail(email: string) {
  const at = email.lastIndexOf("@");
  if (at < 0) return masked(email);
  const domain = email.slice(at + 1).toLowerCase();
  const ending = domain.lastIndexOf(".");
  const shown = COMMON_PROVIDERS.has(domain) ? domain : `${masked(domain)}${ending < 0 ? "" : domain.slice(ending)}`;
  return `${masked(email.slice(0, at))}@${shown}`;
}
