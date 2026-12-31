import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export type HardcodedText = { line: number; text: string };

/**
 * In a comment on the line of a text, or above a statement for all of it but
 * the functions in it: what is added to a function later needs its own reason.
 */
const ENGLISH_ONLY = /i18n-english:\s*\p{L}/gu;

/** Props and fields that show or read out what they hold, so even one lower-case word is a text. */
const SHOWN = new Set([
  "accessibilityHint", "accessibilityLabel", "actionLabel", "alt", "aria-description", "aria-label", "closeLabel", "confirmLabel",
  "description", "detail", "help", "label", "message", "placeholder", "primary", "subject", "title",
]);

/** Calls that show what they are given. */
const SHOWN_CALLS = /^(toast(\.\w+)?|alert|show(Notice|Toast)|set(Error|Message|Notice))$/;

/** Constants whose values are shown, so a word in them is a text: `const VIEW_LABELS = { week: "week" }`. */
const SHOWN_HOLDER = /(label|message|text|title)s?$/i;

/** Props that never hold a text. */
const NOT_SHOWN = /^(className|class|style|key|id|name|type|variant|size|role|href|rel|target|to|testID|autoComplete|data-.*|.*ClassName|aria-(?!label$|description$).*)$/;

/** Calls whose strings go to a log, to a developer or to the catalogue. */
const NOT_SHOWN_CALLS = /^(console|logger)\.|^(cn|cva|require|t|t[A-Z]\w*|toLogPayload)$/;

/** Names no language translates. */
const NAMES = /\b(Apple|CalDAV|Filip Tůma|Google Calendar|Google|iCloud|Musubi|Outlook)(?!\p{L})/gu;
const ADDRESS = /^(https?:\/\/\S+|\S+@\S+)$/;

const hasLetters = (text: string) => /\p{L}/u.test(text.replace(NAMES, "").replaceAll("{…}", ""));

/** Two words with a space between them, or one that starts a sentence. */
const readsAsText = (text: string) => /\p{L}[\p{P}]*\s+[\p{P}]*\p{L}/u.test(text.replaceAll("{…}", "n")) || /^\p{Lu}\p{Ll}+[.!?…]?$/u.test(text.trim());

/** What an email template says once its markup is gone. */
const withoutMarkup = (html: string) =>
  html.replace(/<style[\s\S]*?<\/style>|<!--[\s\S]*?-->|<[^>]*>/g, " ").replace(/&\w+;/g, " ");

function nameOf(node: ts.Node) {
  if (ts.isJsxAttribute(node)) return node.name.getText();
  if (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name)) return node.name.text;
  return undefined;
}

/** `count === 1 ? "event" : "events"`: a plural written by hand. */
const picksPlural = (node: ts.ConditionalExpression) =>
  ts.isBinaryExpression(node.condition) && /^[!=]==?$/.test(node.condition.operatorToken.getText()) && node.condition.right.getText() === "1";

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
    if (ts.isConditionalExpression(parent) && picksPlural(parent)) return "shown";
    if (ts.isCallExpression(parent) && child !== parent.expression && SHOWN_CALLS.test(parent.expression.getText())) return "shown";
    if (ts.isVariableDeclaration(parent) && SHOWN_HOLDER.test(parent.name.getText())) return "shown";
    const name = nameOf(parent);
    if (name && SHOWN.has(name)) return "shown";
    if (name && ts.isJsxAttribute(parent)) return NOT_SHOWN.test(name) ? "hidden" : "unknown";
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
  const lineOf = (position: number) => file.getLineAndCharacterOfPosition(position).line;
  const found: HardcodedText[] = [];

  // Outside a text, the words can only stand in a comment.
  const texts: ts.Node[] = [];
  const collect = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) texts.push(node);
    ts.forEachChild(node, collect);
  };
  collect(file);
  const reasons = [...source.matchAll(ENGLISH_ONLY)]
    .map(({ index }) => index)
    .filter((index) => !texts.some((node) => node.getStart() <= index && index < node.end));
  const reasonLines = new Set(reasons.map(lineOf));

  const visit = (node: ts.Node, english: boolean) => {
    const above = ts.isStatement(node) && reasons.some((index) => node.getFullStart() <= index && index < node.getStart());
    const allowed = !ts.isFunctionLike(node) && (english || above);
    const text = allowed ? undefined : saidByMistake(node);
    if (text !== undefined) {
      const line = lineOf(node.getStart());
      if (!reasonLines.has(line)) found.push({ line: line + 1, text: text.replace(/\s+/g, " ").trim() });
    }
    ts.forEachChild(node, (child) => visit(child, allowed));
  };
  visit(file, false);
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
