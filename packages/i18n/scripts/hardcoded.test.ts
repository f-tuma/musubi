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

test("a single word is found where only a person reads it", () => {
  assert.deepEqual(found(`toast("saved");`), ["saved"]);
  assert.deepEqual(found(`const VIEW_LABELS = { week: "week" };`), ["week"]);
  assert.deepEqual(found("const length = `${n} min`;"), ["{…} min"]);
  assert.deepEqual(found(`const word = n === 1 ? "event" : "events";`), ["event", "events"]);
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
    `const query = { kind: "week", id: "calendar" };`,
    `load(kind === "week" ? "events" : "tasks");`,
    "const key = `${kind}:${id}`;",
    "const html = `<p style=\"color: red\">${text}</p>`;",
  ]) assert.deepEqual(found(source), [], source);
});

test("English on purpose needs a reason", () => {
  assert.deepEqual(found(`/** i18n-english: we read it. */\nconst QUESTION = "What happened?";`), []);
  assert.deepEqual(found(`/** i18n-english: */\nconst QUESTION = "What happened?";`), ["What happened?"]);
  assert.deepEqual(found(`ask("What happened?"); // i18n-english: we read it.`), []);
});

test("one reason does not cover what is written in a function, or stand in a text", () => {
  assert.deepEqual(found(`/** i18n-english: we read it. */\nfunction Report() { return <p>What happened?</p>; }`), ["What happened?"]);
  assert.deepEqual(found(`/** i18n-english: we read it. */\nconst Report = () => <p>What happened?</p>;`), ["What happened?"]);
  assert.deepEqual(found(`setError("Could not save. i18n-english: x");`), ["Could not save. i18n-english: x"]);
});

test("a converted place that is gone is reported", () => {
  assert.equal(hardcodedProblems("/", ["no/such/folder"]).length, 1);
});
