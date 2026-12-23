import assert from "node:assert/strict";
import { signInsEndedNotice } from "./sign-ins-ended";

assert.equal(signInsEndedNotice({ signInsEnded: "password" })?.title, "Your passphrase was removed");
assert.equal(signInsEndedNotice({ signInsEnded: "other" })?.title, "Your other sign-ins ended");
// An older server says nothing, and a value from a newer one is not guessed at.
for (const answer of [{}, { token: "x" }, { signInsEnded: "later" }, null, undefined, "text"]) assert.equal(signInsEndedNotice(answer), null);
