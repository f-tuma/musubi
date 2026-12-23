import assert from "node:assert/strict";
import { signInsEndedCookieNotice, signInsEndedCookieValue, signInsEndedNotice } from "./sign-ins-ended";

assert.equal(signInsEndedNotice({ signInsEnded: "password" })?.title, "Your passphrase was removed");
assert.equal(signInsEndedNotice({ signInsEnded: "other" })?.title, "Your other sign-ins ended");
// An older server says nothing, and a value from a newer one is not guessed at.
for (const answer of [{}, { token: "x" }, { signInsEnded: "later" }, null, undefined, "text"]) assert.equal(signInsEndedNotice(answer), null);

const value = signInsEndedCookieValue("password", "user-1");
assert.equal(signInsEndedCookieNotice(value, "user-1")?.title, "Your passphrase was removed");
for (const [cookie, user] of [[value, "user-2"], [value, undefined], ["password.", ""], ["password", "user-1"], ["later.user-1", "user-1"], [null, "user-1"]] as const) {
  assert.equal(signInsEndedCookieNotice(cookie, user), null);
}
