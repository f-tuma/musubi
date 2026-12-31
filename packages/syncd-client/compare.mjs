// The client in src/ is a copy of clients/typescript/src in the musubi-sync
// repository, which generates it from the contract. It is never edited here.
//
//   pnpm --filter @musubi/syncd-client compare <musubi-sync checkout> [commit]
//     fails when the copy differs from that commit (default HEAD)
//   … --update
//     copies the client of that commit and records it in SOURCE
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const FILES = ["index.ts", "schema.ts"];
const update = process.argv.includes("--update");
const [checkout, revision = "HEAD"] = process.argv.slice(2).filter((argument) => !["--", "--update"].includes(argument));
if (!checkout) {
  console.error("usage: compare <musubi-sync checkout> [commit] [--update]");
  process.exit(2);
}
// pnpm runs the script in the package; the path is meant from where it was typed.
const directory = resolve(process.env.INIT_CWD ?? ".", checkout);
const git = (...args) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const here = (name) => new URL(name, import.meta.url);

const commit = git("rev-parse", "--verify", `${revision}^{commit}`).trim();
const recorded = readFileSync(here("SOURCE"), "utf8").trim();
const differing = FILES.filter((file) => {
  const source = git("show", `${commit}:clients/typescript/src/${file}`);
  if (update) writeFileSync(here(`src/${file}`), source);
  return source !== readFileSync(here(`src/${file}`), "utf8");
});
if (update) writeFileSync(here("SOURCE"), `${commit}\n`);
if (differing.length) {
  console.error(`The client differs from musubi-sync ${commit}: ${differing.join(", ")}. The copy was made from ${recorded}.`);
  process.exit(1);
}
console.log(update ? `Copied from musubi-sync ${commit}.` : `The client equals musubi-sync ${commit}.`);
