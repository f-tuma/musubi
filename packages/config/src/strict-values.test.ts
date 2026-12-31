// A value the server does not understand stops the start and names its variable;
// it is never read as "off" or as a default, and never repeated in the error.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const required = {
  DATABASE_URL: "postgres://user:pass@localhost:5432/test",
  ENVIRONMENT: "test",
  BETTER_AUTH_URL: "http://localhost:7531",
};
const key = "0123456789abcdefABCDEF0123456789".repeat(2);
const flags = [
  "EVENT_TIME_EDITS_ENABLED", "ICLOUD_PERSONAL_CONTENT_WRITES_ENABLED", "PROVIDER_REMINDER_EDITS_ENABLED",
  "CALDAV_ALARM_EDITS_ENABLED", "GOOGLE_AVAILABILITY_ENABLED", "PROVIDER_RSVP_EDITS_ENABLED",
  "ICLOUD_RSVP_EDITS_ENABLED", "ICLOUD_ORGANIZER_CREATE_ENABLED", "PROVIDER_ORGANIZER_EDITS_ENABLED",
  "CALDAV_ORGANIZER_EDITS_ENABLED", "S3_FORCE_PATH_STYLE", "REQUIRE_EMAIL_VERIFICATION",
  "FEDERATION_ALLOW_PRIVATE_HOSTS",
];

const run = promisify(execFile);
const configURL = new URL("./index.ts", import.meta.url).href;
/** Loads the real configuration in its own process, as a server start does. */
async function start(env: Record<string, string>) {
  const { stdout } = await run(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    try {
      const { config } = await import(${JSON.stringify(configURL)});
      process.stdout.write(JSON.stringify({ config }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ refused: error.message }));
    }
  `], { env: { ...required, ...env }, timeout: 30_000 });
  return JSON.parse(stdout) as { refused?: string; config: typeof import("./index").config };
}

async function main() {
  Object.assign(process.env, required);
  const { parseCaldavEncKey, parseCoreConfig, parseEnvironment, parseExternalSyncInterval, parseFlag, parsePort,
    parseProviderBudgetLimits, parseSignUpAllowlist, parseTrustedProxies } = await import("./index");

  const refuses = (name: string, value: string, parse: () => unknown) =>
    assert.throws(parse, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(name), `${name} is named: ${error.message}`);
      if (value.length > 5) assert.ok(!error.message.includes(value), `the value of ${name} is not repeated`);
      return true;
    }, `${name}=${JSON.stringify(value)}`);

  for (const value of [undefined, "", "false"]) assert.equal(parseFlag("FLAG", value), false);
  assert.equal(parseFlag("FLAG", "true"), true);
  for (const value of ["TRUE", "True", "1", "0", "yes", "no", "on", "off", " true", "true ", "\"true\"", " "]) {
    refuses("FLAG", value, () => parseFlag("FLAG", value));
  }

  for (const value of [undefined, "", " "]) assert.equal(parsePort("PORT", value, 7531), 7531);
  for (const [value, port] of [["1", 1], ["587", 587], [" 465 ", 465], ["65535", 65_535]] as const) {
    assert.equal(parsePort("PORT", value, 7531), port);
  }
  for (const value of ["0", "65536", "-1", "587.5", "1e3", "0x1d6b", "587/tcp", "smtp-port"]) {
    refuses("PORT", value, () => parsePort("PORT", value, 7531));
  }

  assert.equal(parseExternalSyncInterval(undefined), 5);
  for (const [value, minutes] of [["0", 0], ["5", 5], [" 15 ", 15], ["0.5", 0.5], ["35791", 35_791]] as const) {
    assert.equal(parseExternalSyncInterval(value), minutes);
  }
  assert.ok(parseExternalSyncInterval("35791") * 60_000 < 2 ** 31, "the longest interval still fits a timer");
  for (const value of ["", " ", "-1", "5m", "5 minutes", "off", "false", "Infinity", "35792"]) {
    refuses("EXTERNAL_SYNC_INTERVAL_MIN", value, () => parseExternalSyncInterval(value));
  }

  for (const value of [undefined, "", " "]) assert.equal(parseCaldavEncKey(value), "");
  assert.equal(parseCaldavEncKey(key), key);
  assert.equal(parseCaldavEncKey(` ${key}\n`), key);
  for (const value of [key.slice(1), `${key}a`, `${key}zz`, key.replace("0", "g"), "private-config-value"]) {
    refuses("CALDAV_ENC_KEY", value, () => parseCaldavEncKey(value));
  }

  const core = { SYNCD_URL: "http://core:8080/", SYNCD_ADMIN_KEY: "private-admin-key-of-the-local-core" };
  for (const none of [{}, { SYNCD_URL: "", SYNCD_ADMIN_KEY: " " }]) assert.equal(parseCoreConfig(none, ""), null);
  assert.deepEqual(parseCoreConfig(core, key), { url: "http://core:8080", adminKey: core.SYNCD_ADMIN_KEY });
  refuses("SYNCD_ADMIN_KEY", core.SYNCD_URL, () => parseCoreConfig({ SYNCD_URL: core.SYNCD_URL }, key));
  refuses("SYNCD_URL", core.SYNCD_ADMIN_KEY, () => parseCoreConfig({ SYNCD_ADMIN_KEY: core.SYNCD_ADMIN_KEY }, key));
  refuses("SYNCD_ADMIN_KEY", "too-short", () => parseCoreConfig({ ...core, SYNCD_ADMIN_KEY: "too-short" }, key));
  refuses("CALDAV_ENC_KEY", core.SYNCD_ADMIN_KEY, () => parseCoreConfig(core, ""));
  for (const value of ["core:8080", "ftp://core:8080", "http://admin:secret@core:8080"]) {
    refuses("SYNCD_URL", value, () => parseCoreConfig({ ...core, SYNCD_URL: value }, key));
  }

  // Lists name the position of the entry, not the entry.
  refuses("ENVIRONMENT", "production", () => parseEnvironment("production"));
  refuses("TRUSTED_PROXIES entry 2", "cloudflare", () => parseTrustedProxies("10.0.0.1, cloudflare"));
  refuses("SIGNUP_ALLOWED_EMAILS entry 2", "family.cz", () => parseSignUpAllowlist("true", "ana@example.com,family.cz"));
  for (const value of ["not json", '{"google-calendar":{}}', '{"google":{"calendar":{}}}', '{"google":{"account":{"capacity":0,"refillPerSecond":1}}}',
    '{"google":{"account":{"capacity":1,"refillPerSecond":0.001}}}']) {
    refuses("EXTERNAL_PROVIDER_BUDGETS_JSON", value, () => parseProviderBudgetLimits(value));
  }

  // Every variable reaches its parser when the server starts.
  const s3 = { S3_BUCKET: "media", S3_REGION: "eu-central-1" };
  const [empty, on, ...refused] = await Promise.all([
    start({ ...s3, ...Object.fromEntries([...flags, "API_SERVER_PORT", "SMTP_PORT", "CALDAV_ENC_KEY"].map((name) => [name, ""])) }),
    start({ ...s3, ...Object.fromEntries(flags.map((name) => [name, "true"])), SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465", API_SERVER_PORT: "8080", EXTERNAL_SYNC_INTERVAL_MIN: "0.5", CALDAV_ENC_KEY: key }),
    ...[...flags, "API_SERVER_PORT", "SMTP_PORT", "EXTERNAL_SYNC_INTERVAL_MIN", "CALDAV_ENC_KEY"].map(async (name) =>
      ({ name, ...await start({ ...s3, [name]: "private-config-value" }) })),
  ]);
  const switches = ({ config: { api, media, security } }: typeof on) => [
    api.eventTimeEditsEnabled, api.icloudPersonalContentWritesEnabled, api.providerReminderEditsEnabled,
    api.caldavAlarmEditsEnabled, api.googleAvailabilityEnabled, api.providerRsvpEditsEnabled,
    api.icloudRsvpEditsEnabled, api.icloudOrganizerCreateEnabled, api.providerOrganizerEditsEnabled,
    api.caldavOrganizerEditsEnabled, media.s3?.forcePathStyle, security.requireEmailVerification,
    security.federationAllowPrivateHosts,
  ];
  assert.equal(empty.refused, undefined);
  assert.deepEqual(switches(empty), flags.map(() => false));
  assert.deepEqual([empty.config.api.port, empty.config.smtp.port, empty.config.api.externalSyncIntervalMin, empty.config.security.caldavEncKey], [7531, 0, 5, ""]);
  assert.equal(on.refused, undefined);
  assert.deepEqual(switches(on), flags.map(() => true));
  assert.deepEqual([on.config.api.port, on.config.smtp.port, on.config.api.externalSyncIntervalMin, on.config.security.caldavEncKey], [8080, 465, 0.5, key]);
  for (const { name, refused: message } of refused) {
    assert.match(message ?? "", new RegExp(`^Invalid ${name}\\. Expected `), name);
    assert.ok(!message?.includes("private-config-value"), name);
  }

  console.log("strict configuration values: OK");
}

void main();
