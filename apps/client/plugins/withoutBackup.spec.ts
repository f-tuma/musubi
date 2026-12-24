import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

const withoutBackup = createRequire(import.meta.url)("./withoutBackup.js");
let root = "";
afterEach(() => rm(root, { force: true, recursive: true }));

/** Runs what the plugin adds to a prebuild, on a project in a new folder. */
async function prebuild(application: Record<string, string>) {
  root = await mkdtemp(path.join(tmpdir(), "musubi-backup-"));
  const { mods } = withoutBackup({ name: "Musubi", slug: "musubi" });
  const run = (mod: (config: object) => Promise<{ modResults: { manifest: { application: { $: Record<string, string> }[] } } }>, modResults: object) =>
    mod({ modRequest: { platformProjectRoot: root }, modResults });
  await run(mods.android.dangerous, {});
  const { modResults } = await run(mods.android.manifest, { manifest: { application: [{ $: { "android:name": ".MainApplication", ...application } }] } });
  return modResults.manifest.application[0].$;
}

it("lets nothing that the app stores into a backup or a transfer to another phone", async () => {
  const application = await prebuild({ "android:fullBackupContent": "@xml/secure_store_backup_rules" });
  const read = (attribute: string) => readFile(path.join(root, "app/src/main/res/xml", `${application[attribute].replace("@xml/", "")}.xml`), "utf8");
  const [old, current] = await Promise.all([read("android:fullBackupContent"), read("android:dataExtractionRules")]);
  const everything = ["database", "device_database", "device_file", "device_root", "device_sharedpref", "external", "file", "root", "sharedpref"];
  for (const rules of [old, current.split("<cloud-backup>")[1].split("</cloud-backup>")[0], current.split("<device-transfer>")[1]]) {
    expect([...rules.matchAll(/<exclude domain="(\w+)" path="\."\/>/g)].map(([, domain]) => domain).sort()).toEqual(everything);
    expect(rules).not.toContain("<include");
  }
});

it("is the only one that writes backup rules", async () => {
  const { default: config } = await import("../app.config");
  expect(config.plugins).toContainEqual(["expo-secure-store", { configureAndroidBackup: false }]);
  expect(config.plugins).toContain("./plugins/withoutBackup");
});
