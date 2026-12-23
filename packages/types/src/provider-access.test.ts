import assert from "node:assert/strict";
import { providerAccessLeft } from "./provider-access";

const left = (outcome: string, provider = "google") => providerAccessLeft({ providers: [{ provider, outcome }] })?.name;

// The provider confirmed it, or the account was connected again: nothing to say.
for (const outcome of ["withdrawn", "already_invalid", "reconnected"]) assert.equal(left(outcome), undefined, outcome);
// Everything else leaves the access in place and names where to remove it.
for (const outcome of ["failed", "shared", "no_token", "not_supported", "something-new"]) {
  assert.equal(left(outcome), "Google", outcome);
}
assert.equal(left("not_supported", "microsoft"), "Microsoft");
assert.deepEqual(providerAccessLeft({ providers: [{ provider: "google", outcome: "failed" }] })?.links, [
  { href: "https://myaccount.google.com/permissions", label: "Remove at Google" },
]);
// A CalDAV password is not an access Musubi can name a page for.
assert.equal(left("not_supported", "caldav"), undefined);
// One account withdrawn, another not: the one that stayed is reported.
assert.equal(
  providerAccessLeft({
    providers: [
      { provider: "google", outcome: "withdrawn" },
      { provider: "microsoft", outcome: "not_supported" },
    ],
  })?.name,
  "Microsoft",
);
// An older server answers "OK"; anything unreadable yields nothing.
for (const answer of ["OK", null, undefined, {}, { providers: "x" }, { providers: [null, 3, { provider: 1 }] }]) {
  assert.equal(providerAccessLeft(answer), undefined);
}

console.log("provider access left self-check: OK");
