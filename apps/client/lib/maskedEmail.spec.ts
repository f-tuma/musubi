import { expect, it } from "vitest";
import { maskedEmail } from "./maskedEmail";

it.each([
  ["filip@gmail.com", "f•••@gmail.com"],
  ["Jana.Nova@Seznam.cz", "J•••@seznam.cz"],
  // An own domain names its person as well as the part before it.
  ["me@novak.example", "m•••@n•••.example"],
  ["me@mail.novak.co.uk", "m•••@m•••.uk"],
  ["me@gmail.com.novak.example", "m•••@g•••.example"],
  ["admin@localhost", "a•••@l•••"],
  ['"a@b"@novak.example', '"•••@n•••.example'],
])("masks %s", (email, shown) => {
  expect(maskedEmail(email)).toBe(shown);
});
