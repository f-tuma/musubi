import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToString } from "react-dom/server";
import { settings } from "./areas/settings";
import { loadLanguage } from "./load";
import { LanguageProvider, useText } from "./react";

function Title() {
  return <h1>{useText(settings)("window.title")}</h1>;
}

test("renders on the server, in English without a provider and in the provided language with one", async () => {
  await loadLanguage("cs");
  assert.equal(renderToString(<Title />), "<h1>Settings</h1>");
  assert.equal(renderToString(<LanguageProvider value="cs"><Title /></LanguageProvider>), "<h1>Nastavení</h1>");
});
