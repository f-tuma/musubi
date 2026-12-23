import assert from "node:assert/strict";
import { isInviteToken } from "./invite";

const TOKEN = "0190c3b2-7d7e-7a1c-9f3e-5b2a4c6d8e0f";

// The one shape every invite entry point accepts: the API's invite page and
// federation preview, the web invite route and the phone's invite screen.
for (const token of [TOKEN, TOKEN.toUpperCase(), "0123456789abcdef", "a".repeat(64)]) {
  assert.equal(isInviteToken(token), true, token);
}

for (const value of [
  "",
  ".",
  "..",
  "%2e%2e",
  "..%2f",
  "../debug",
  `${TOKEN}/..`,
  `${TOKEN}%2f..`,
  `${TOKEN}?server=https://evil.test`,
  `${TOKEN}#x`,
  ` ${TOKEN}`,
  `${TOKEN}\n`,
  "0123456789abcde",
  "a".repeat(65),
  "not-hex-zzzzzzzzzzzzzzzzzzzz",
  undefined,
  null,
  [TOKEN],
  { token: TOKEN },
]) {
  assert.equal(isInviteToken(value), false, JSON.stringify(value));
}

console.log("invite token ok");
