import assert from "node:assert/strict";
import { test } from "node:test";
import { hardcodedProblems, hardcodedTexts } from "./hardcoded";

const found = (source: string) => hardcodedTexts(source).map(({ text }) => text);

test("a text written in the code is found wherever it is shown", () => {
  assert.deepEqual(found(`<p>Loading settings…</p>`), ["Loading settings…"]);
  assert.deepEqual(found(`<Row label="theme" />`), ["theme"]);
  assert.deepEqual(found(`<Row label={open ? "Close" : t("open")} />`), ["Close"]);
  assert.deepEqual(found(`<p>{busy ? "saving" : null}</p>`), ["saving"]);
  assert.deepEqual(found("showNotice({ message: `${name} deleted.` });"), ["{…} deleted."]);
  assert.deepEqual(found(`setError("Could not save.");`), ["Could not save."]);
  assert.deepEqual(found("const html = `<p style=\"color: red\">Hi ${name}</p>`;"), ["Hi {…}"]);
});

test("what nobody reads is left alone", () => {
  for (const source of [
    `import x from "Some Module";`,
    `<Row className="flex gap-2" label={t("a.b")} rel="noopener noreferrer" />`,
    `console.error("Could not save", error);`,
    `if (kind === "Not Now") run();`,
    `<Row label={kind === "Google" ? t("a") : t("b")} />`,
    `<Input placeholder="https://caldav.example.com" />`,
    `<Row label="Google Calendar" />`,
    "const html = `<p style=\"color: red\">${text}</p>`;",
  ]) assert.deepEqual(found(source), [], source);
});

test("English on purpose needs a reason", () => {
  assert.deepEqual(found(`/** i18n-english: we read it. */\nfunction report() { return "What happened?"; }`), []);
  assert.deepEqual(found(`/** i18n-english: */\nfunction report() { return "What happened?"; }`), ["What happened?"]);
});

test("a converted place that is gone is reported", () => {
  assert.equal(hardcodedProblems("/", ["no/such/folder"]).length, 1);
});
