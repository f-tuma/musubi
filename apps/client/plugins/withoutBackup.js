const fs = require("node:fs/promises");
const path = require("node:path");
const { AndroidConfig, withAndroidManifest, withDangerousMod } = require("@expo/config-plugins");

// "root" is everything that no other domain names. The device_ domains are open before the first unlock.
const DOMAINS = ["root", "file", "database", "sharedpref", "external", "device_root", "device_file", "device_database", "device_sharedpref"];
const exclude = (indent) => DOMAINS.map((domain) => `${indent}<exclude domain="${domain}" path="."/>`).join("\n");

/** Android 11 and older. */
const BACKUP_RULES = `<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>
${exclude("  ")}
</full-backup-content>
`;
/** Since Android 12. A transfer to a new phone happens also in an app that allows no backup. */
const EXTRACTION_RULES = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
${exclude("    ")}
  </cloud-backup>
  <device-transfer>
${exclude("    ")}
  </device-transfer>
</data-extraction-rules>
`;

/**
 * Nothing that the app stores leaves the phone by a backup or a transfer: the
 * widget and the scheduled reminders hold titles, and all of it comes from the
 * server again after a sign-in.
 */
module.exports = function withoutBackup(config) {
  config = withAndroidManifest(config, (cfg) => {
    const { $: application } = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults);
    application["android:fullBackupContent"] = "@xml/musubi_backup_rules";
    application["android:dataExtractionRules"] = "@xml/musubi_data_extraction_rules";
    return cfg;
  });
  return withDangerousMod(config, ["android", async (cfg) => {
    const xml = path.join(cfg.modRequest.platformProjectRoot, "app/src/main/res/xml");
    await fs.mkdir(xml, { recursive: true });
    await fs.writeFile(path.join(xml, "musubi_backup_rules.xml"), BACKUP_RULES);
    await fs.writeFile(path.join(xml, "musubi_data_extraction_rules.xml"), EXTRACTION_RULES);
    return cfg;
  }]);
};
