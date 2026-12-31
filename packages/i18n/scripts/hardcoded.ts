import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export type HardcodedText = { line: number; text: string };

/** In a comment on the line of a text, or above a statement for all of it. The reason follows. */
const ENGLISH_ONLY = /i18n-english:\s*\p{L}/u;

/** Props and fields that show or read out what they hold, so even one lower-case word is a text. */
const SHOWN = new Set([
  "accessibilityHint", "accessibilityLabel", "actionLabel", "alt", "aria-description", "aria-label", "closeLabel", "confirmLabel",
  "description", "detail", "help", "label", "message", "placeholder", "primary", "subject", "title",
]);

/** Props that never hold a text. */
const NOT_SHOWN = /^(className|class|style|key|id|name|type|variant|size|role|href|rel|target|to|testID|autoComplete|data-.*|.*ClassName|aria-(?!label$|description$).*)$/;

/** Calls whose strings go to a log, to a developer or to the catalogue. */
const NOT_SHOWN_CALLS = /^(console|logger)\.|^(cn|cva|require|t|t[A-Z]\w*|toLogPayload)$/;

/** Names no language translates. */
const NAMES = /\b(Apple|CalDAV|Filip Tůma|Google Calendar|Google|iCloud|Musubi|Outlook)(?!\p{L})/gu;
const ADDRESS = /^(https?:\/\/\S+|\S+@\S+)$/;

const hasLetters = (text: string) => /\p{L}/u.test(text.replace(NAMES, "").replaceAll("{…}", ""));

/** Two words with a space between them, or one that starts a sentence. */
const readsAsText = (text: string) => /\p{L}[\p{P}]*\s+[\p{P}]*\p{L}/u.test(text) || /^\p{Lu}\p{Ll}+[.!?…]?$/u.test(text.trim());

/** What an email template says once its markup is gone. */
const withoutMarkup = (html: string) =>
  html.replace(/<style[\s\S]*?<\/style>|<!--[\s\S]*?-->|<[^>]*>/g, " ").replace(/&\w+;/g, " ");

function nameOf(node: ts.Node) {
  if (ts.isJsxAttribute(node)) return node.name.getText();
  if (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name)) return node.name.text;
  return undefined;
}

type Place = "shown" | "unknown" | "hidden";

/** Where a string ends up, read from the nodes around it. */
function placeOf(node: ts.Node): Place {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isTypeNode(parent) || ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return "hidden";
    if (ts.isCallExpression(parent) && child !== parent.expression && NOT_SHOWN_CALLS.test(parent.expression.getText())) return "hidden";
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === child) return "hidden";
    if (ts.isPropertyAssignment(parent) && parent.name === child) return "hidden";
    if (ts.isCaseClause(parent) && parent.expression === child) return "hidden";
    if (ts.isConditionalExpression(parent) && parent.condition === child) return "hidden";
    if (ts.isBinaryExpression(parent) && /^(?:[!=]==?|[<>]=?|in)$/.test(parent.operatorToken.getText())) return "hidden";
    const name = nameOf(parent);
    if (name && SHOWN.has(name)) return "shown";
    if (name) return ts.isJsxAttribute(parent) && NOT_SHOWN.test(name) ? "hidden" : "unknown";
    if (ts.isJsxExpression(parent) && !ts.isJsxAttribute(parent.parent)) return "shown";
    if (ts.isStatement(parent) || ts.isFunctionLike(parent)) return "unknown";
  }
  return "unknown";
}

function saidByMistake(node: ts.Node): string | undefined {
  if (ts.isJsxText(node)) return hasLetters(node.text) ? node.text : undefined;
  let text: string;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
  else if (ts.isTemplateExpression(node)) text = node.head.text + node.templateSpans.map((span) => `{…}${span.literal.text}`).join("");
  else return undefined;
  if (/<\/?[a-z][^>]*>/i.test(text)) return hasLetters(withoutMarkup(text)) ? withoutMarkup(text) : undefined;
  if (!hasLetters(text) || ADDRESS.test(text)) return undefined;
  const place = placeOf(node);
  return place === "shown" || (place === "unknown" && readsAsText(text)) ? text : undefined;
}

/** Texts written in the code of one file. */
export function hardcodedTexts(source: string, fileName = "file.tsx"): HardcodedText[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const lines = source.split("\n");
  const found: HardcodedText[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isStatement(node) && ENGLISH_ONLY.test(source.slice(node.getFullStart(), node.getStart()))) return;
    const text = saidByMistake(node);
    if (text !== undefined) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart());
      if (!ENGLISH_ONLY.test(lines[line] ?? "")) found.push({ line: line + 1, text: text.replace(/\s+/g, " ").trim() });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function filesOf(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path)
    .flatMap((name) => filesOf(join(path, name)))
    .filter((file) => /\.tsx?$/.test(file) && !/\.(test|spec|stories)\.tsx?$/.test(file));
}

/** One line per problem. A converted place that is gone is a problem too, or its check would be gone with it. */
export function hardcodedProblems(root: string, converted: readonly string[]): string[] {
  return converted.flatMap((place) => {
    if (!existsSync(join(root, place))) return [`${place}: is in scripts/converted.ts, but does not exist`];
    return filesOf(join(root, place)).flatMap((path) =>
      hardcodedTexts(readFileSync(path, "utf8"), path).map(({ line, text }) =>
        `${path.slice(root.length + 1)}:${line}: "${text.slice(0, 80)}" belongs in packages/i18n/locales/en`),
    );
  });
}
