import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { flattenTokens, penpotTokens } from "./penpot-tokens";
import { themeTokens } from "./theme-tokens";

const generatedPath = fileURLToPath(
  new URL("../design-tokens.json", import.meta.url),
);

// ── Colours survive the trip out ─────────────────────────────────────────────
// The point of the file is that a design tool can edit these and the code can
// read them back, so a value that arrives wrong is worse than no file at all —
// it looks like a decision somebody made.
{
  const tokens = penpotTokens() as Record<
    string,
    Record<string, { $type: string; $value: string }>
  >;

  // Colours leave exactly as the source writes them.
  assert.equal(tokens.light!.surfaceCanvas!.$value, themeTokens.light.surfaceCanvas);
  assert.equal(tokens.light!.scrim!.$value, themeTokens.light.scrim);
  assert.deepEqual(Object.keys(tokens.light!), Object.keys(themeTokens.light));
  assert.deepEqual(Object.keys(tokens.dark!), Object.keys(themeTokens.dark));
  for (const scheme of ["light", "dark", "calendarLight", "calendarDark"]) {
    for (const [name, token] of Object.entries(tokens[scheme]!)) {
      assert.match(token.$value, /^#(?:[\da-f]{6}|[\da-f]{8})$/, `${scheme}.${name}`);
    }
  }
  assert.equal(tokens.calendarLight!.sky!.$value, "#88bdfe");
  assert.equal(tokens.calendarLight!.skyPastInk!.$value, "#0a2a52");

  // Leaf names are the code's own names, so reading the file back needs no
  // mapping table. A group in between would be a place for one to go wrong.
  assert.ok("surfaceCanvas" in tokens.light!);
  assert.ok(!("surface" in tokens.light!));

  // Dimensions and durations carry their unit, which is what a design tool reads.
  assert.equal(tokens.spacing!["4"]!.$value, "16px");
  assert.equal(tokens.spacing!["4"]!.$type, "dimension");
  assert.equal(tokens.text!["14"]!.$value, "14px");
  assert.equal(tokens.motion!.standard!.$value, "220ms");
  assert.equal(tokens.motion!.standard!.$type, "duration");
  assert.equal(tokens.radius!.pill!.$value, "999px");
}

// ── And back in again ────────────────────────────────────────────────────────
// A design tool may nest differently, reorder, or hang a `$description` beside a
// value on the way out. Only the leaf paths are the agreement, so reading has to
// find them wherever they sit.
{
  const nested = {
    light: {
      $description: "edited in a design tool",
      surfaceCanvas: { $type: "color", $value: "#F4F1E8" },
    },
    spacing: { 4: { $type: "dimension", $value: "18px" } },
  };
  const flat = flattenTokens(nested);
  assert.equal(flat.get("light.surfaceCanvas"), "#f4f1e8");
  assert.equal(flat.get("spacing.4"), "18px");
  assert.equal(flat.size, 2, "$description is not a token");

  // The whole export flattens to one leaf per token and nothing else.
  const round = flattenTokens(penpotTokens());
  assert.equal(round.get("light.borderSubtle"), themeTokens.light.borderSubtle);
  assert.equal(round.get("motion.standard"), "220ms");
  assert.equal(round.get("font.sans"), '["Figtree","system-ui","sans-serif"]');
}

// ── The committed file is the current one ────────────────────────────────────
// Generated and committed, so a design tool can import it straight from the
// repository. That only holds if nobody edits a token without regenerating.
{
  const committed = readFileSync(generatedPath, "utf8");
  assert.equal(
    committed,
    `${JSON.stringify(penpotTokens(), null, 2)}\n`,
    "design-tokens.json is stale — run `pnpm generate` in packages/design-system",
  );
}

console.log("penpot token export self-check: OK");
