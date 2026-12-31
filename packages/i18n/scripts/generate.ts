// Writes the typed modules from the texts in `locales`: one per area, and one
// per translated language. `--check` fails when a file is out of date, a
// translation does not fit its source text, or converted code holds a text.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { LANGUAGES, SOURCE_LANGUAGE, type Language } from "../src/languages";
import { CONVERTED } from "./converted";
import { hardcodedProblems } from "./hardcoded";
import { areasOf, PACKAGE, problems, readArea, shapes } from "./catalogue";

const HEADER = "// Generated from locales by `pnpm i18n`. Do not edit.\n";
const camel = (name: string) => name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
const pascal = (name: string) => camel(`-${name}`);

function areaModule(name: string) {
  const lines = [...shapes(readArea(SOURCE_LANGUAGE, name))].map(([key, values]) => {
    const fields = [...values].map((value) => `${value}: ${value === "count" ? "number" : "number | string"}`);
    return `  ${JSON.stringify(key)}: ${fields.length ? `{ ${fields.join("; ")} }` : "{}"};`;
  });
  return `${HEADER}import source from "../../locales/${SOURCE_LANGUAGE}/${name}.json";
import { area } from "../area";

export type ${pascal(name)}Texts = {
${lines.join("\n")}
};

export const ${camel(name)} = area<${pascal(name)}Texts>("${name}", source);
`;
}

function languageModule(language: string) {
  const areas = areasOf(language);
  return `${HEADER}${areas.map((name) => `import ${camel(name)} from "../../locales/${language}/${name}.json";`).join("\n")}

export default { ${areas.map((name) => (camel(name) === name ? name : `"${name}": ${camel(name)}`)).join(", ")} };
`;
}

const languages = Object.keys(LANGUAGES) as Language[];
const files = new Map<string, string>();
for (const name of areasOf(SOURCE_LANGUAGE)) files.set(`src/areas/${name}.ts`, areaModule(name));
for (const language of languages) {
  if (language !== SOURCE_LANGUAGE) files.set(`src/translations/${language}.ts`, languageModule(language));
}

if (process.argv.includes("--check")) {
  const wrong = languages.flatMap((language) =>
    areasOf(language).flatMap((name) =>
      areasOf(SOURCE_LANGUAGE).includes(name)
        ? problems(language, name, readArea(language, name), readArea(SOURCE_LANGUAGE, name))
        : [`${language}/${name}.json has no source file`],
    ),
  );
  for (const [file, text] of files) {
    let current = "";
    try {
      current = readFileSync(`${PACKAGE}/${file}`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (current !== text) wrong.push(`${file} is out of date: run pnpm i18n`);
  }
  for (const folder of ["src/areas", "src/translations"]) {
    for (const file of readdirSync(`${PACKAGE}/${folder}`)) {
      if (!files.has(`${folder}/${file}`)) wrong.push(`${folder}/${file} has no texts: delete it`);
    }
  }
  wrong.push(...hardcodedProblems(resolve(PACKAGE, "../.."), CONVERTED));
  for (const line of wrong) console.error(line);
  if (wrong.length) process.exit(1);
  console.log(`${files.size} generated files match their texts, and ${CONVERTED.length} converted places hold none.`);
} else {
  for (const [file, text] of files) {
    mkdirSync(`${PACKAGE}/${file}`.replace(/\/[^/]+$/, ""), { recursive: true });
    writeFileSync(`${PACKAGE}/${file}`, text);
  }
}
