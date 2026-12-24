import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "dev";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

async function main() {
  delete process.env.ICLOUD_RSVP_EDITS_ENABLED;
  process.env.SYNC_OPERATION_V1_ENCODER_ENABLED = "true";
  const {
    config,
    isFederatedAddress,
    isSignUpAllowed,
    parseDevAuthCookiePrefix,
    parseEnvironment,
    parseExternalDeliveryRecoveryMode,
    parseMediaConfig,
    parseSentryConfig,
    parseTelemetrySetting,
    parseSignUpAllowlist,
    parseSyncOperationV1EncoderEnabled,
    parseTrustedProxies,
    validateAuthSecret,
  } = await import("./index");

  assert.equal(config.api.icloudRsvpEditsEnabled, false);
  assert.equal(config.api.syncOperationV1EncoderEnabled, true, "explicit ON reaches runtime configuration");
  assert.equal(parseSyncOperationV1EncoderEnabled(undefined), true);
  assert.equal(parseSyncOperationV1EncoderEnabled("true"), true);
  assert.equal(parseSyncOperationV1EncoderEnabled("false"), false, "explicit opt-out keeps legacy admission");
  for (const value of ["", "TRUE", "False", "1", "0", " true ", " false ", "private-config-value"]) {
    assert.throws(() => parseSyncOperationV1EncoderEnabled(value), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Invalid SYNC_OPERATION_V1_ENCODER_ENABLED. Expected true or false.");
      return true;
    });
  }
  // Exercise real module initialization as well as the parser. A typo must
  // fail boot, while a previous installation's explicit false remains valid.
  const configURL = new URL("./index.ts", import.meta.url).href;
  for (const value of ["false", "private-config-value"]) {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      try {
        const { config } = await import(${JSON.stringify(configURL)});
        process.stdout.write(JSON.stringify(config.api.syncOperationV1EncoderEnabled));
      } catch (error) {
        process.stderr.write(error instanceof Error ? error.message : "Configuration rejected");
        process.exitCode = 1;
      }
    `], {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 4096,
      env: {
        DATABASE_URL: "postgres://user:pass@localhost:5432/test",
        ENVIRONMENT: "test",
        BETTER_AUTH_URL: "http://localhost:7531",
        SYNC_OPERATION_V1_ENCODER_ENABLED: value,
      },
    });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, null);
    assert.equal(child.status, value === "false" ? 0 : 1);
    assert.equal(child.stdout, value === "false" ? "false" : "");
    assert.equal(child.stderr, value === "false" ? "" : "Invalid SYNC_OPERATION_V1_ENCODER_ENABLED. Expected true or false.");
  }
  assert.equal(parseExternalDeliveryRecoveryMode(undefined), "independent");
  for (const mode of ["independent", "legacy", "disabled"] as const) {
    assert.equal(parseExternalDeliveryRecoveryMode(mode), mode);
  }
  for (const mode of ["", "true", "false", "poll", "Independent", " legacy "]) {
    assert.throws(() => parseExternalDeliveryRecoveryMode(mode), /Expected independent, legacy, or disabled/);
  }
  for (const environment of ["dev", "test", "prod"] as const) {
    assert.equal(parseDevAuthCookiePrefix(environment, undefined), undefined);
    assert.equal(parseDevAuthCookiePrefix(environment, "  "), undefined);
  }
  assert.equal(parseDevAuthCookiePrefix("dev", " musubi-qa_2026 "), "musubi-qa_2026");
  assert.equal(parseDevAuthCookiePrefix("dev", "a".repeat(64)), "a".repeat(64));
  for (const value of ["a".repeat(65), "qa.cookie", "qa;cookie", "qa cookie", "qa\ncookie"]) {
    assert.throws(() => parseDevAuthCookiePrefix("dev", value), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /1–64/);
      assert.ok(!error.message.includes(value));
      return true;
    });
  }
  for (const environment of ["test", "prod"] as const) {
    assert.throws(() => parseDevAuthCookiePrefix(environment, "musubi-qa"), /only supported in dev/);
  }
  assert.equal(parseEnvironment("dev"), "dev");
  assert.equal(parseEnvironment("test"), "test");
  assert.equal(parseEnvironment("prod"), "prod");
  assert.throws(
    () => parseEnvironment("production"),
    /Expected dev, test, or prod/,
  );

  assert.doesNotThrow(() => validateAuthSecret("dev", "short"));
  assert.doesNotThrow(() => validateAuthSecret("test", "your_secret_here"));
  assert.throws(() => validateAuthSecret("prod", "short"), /at least 32/);
  assert.doesNotThrow(() =>
    validateAuthSecret("prod", "0123456789abcdef0123456789abcdef"),
  );

  // Unset trusts no public proxy; a typo fails boot instead of being dropped.
  assert.deepEqual(parseTrustedProxies(undefined), []);
  assert.deepEqual(parseTrustedProxies(" "), []);
  assert.deepEqual(parseTrustedProxies(" 173.245.48.0/20, 2400:cb00::/32 ,198.51.100.7"), ["173.245.48.0/20", "2400:cb00::/32", "198.51.100.7"]);
  // Spaces, as GATEWAY_TRUSTED_PROXIES takes them, work too.
  assert.deepEqual(parseTrustedProxies("173.245.48.0/20 2400:cb00::/32\n10.0.0.0/8, ::1"), ["173.245.48.0/20", "2400:cb00::/32", "10.0.0.0/8", "::1"]);
  assert.deepEqual(parseTrustedProxies("2a06:98c0::/16"), ["2a06:98c0::/16"]);
  for (const entry of ["173.245.48.0/33", "2400:cb00::/129", "cloudflare", "10.0.0.0/8/1", "10.0.0.0/", "1.2.3.4/-1", "*"]) {
    assert.throws(() => parseTrustedProxies(`10.0.0.1,${entry}`), /Invalid TRUSTED_PROXIES entry/, entry);
  }
  // Ranges no proxy needs, which together would trust every address.
  for (const entry of ["0.0.0.0/0", "0.0.0.0/1", "128.0.0.0/1", "8.0.0.0/7", "::/0", "2000::/3", "2400::/15"]) {
    assert.throws(() => parseTrustedProxies(`10.0.0.1 ${entry}`), /is wider than/, entry);
  }

  // Unset stays open, so upgrading never locks an existing instance.
  assert.equal(parseSignUpAllowlist(undefined, undefined), null);
  assert.equal(parseSignUpAllowlist("", ""), null);
  assert.equal(parseSignUpAllowlist("false", ""), null);
  assert.equal(isFederatedAddress(" Someone@Federated.Invalid "), true);
  assert.equal(isFederatedAddress("someone@federated.invalid.example.com"), false);
  assert.equal(isFederatedAddress("someone@notfederated.invalid"), false);
  assert.equal(isSignUpAllowed(null, "anyone@example.com"), true);
  assert.deepEqual(parseSignUpAllowlist("true", undefined), []);
  assert.equal(isSignUpAllowed([], "anyone@example.com"), false);
  const allowlist = parseSignUpAllowlist("true", " Ana@Example.com , @family.cz ,");
  assert.deepEqual(allowlist, ["ana@example.com", "@family.cz"]);
  assert.equal(isSignUpAllowed(allowlist, "ANA@example.com"), true);
  assert.equal(isSignUpAllowed(allowlist, "bob@example.com"), false);
  assert.equal(isSignUpAllowed(allowlist, "bob@family.cz"), true);
  // The "@" anchors the domain: a lookalike or a subdomain is someone else.
  assert.equal(isSignUpAllowed(allowlist, "bob@evilfamily.cz"), false);
  assert.equal(isSignUpAllowed(allowlist, "bob@family.cz.evil.com"), false);
  for (const value of ["1", "TRUE", "yes", " true"]) {
    assert.throws(() => parseSignUpAllowlist(value, undefined), /Invalid DISABLE_SIGNUPS/);
  }
  assert.throws(() => parseSignUpAllowlist("true", "family.cz"), /Invalid SIGNUP_ALLOWED_EMAILS entry/);
  // An allowlist on an open server would read as protection it does not give.
  assert.throws(() => parseSignUpAllowlist(undefined, "ana@example.com"), /only applies with DISABLE_SIGNUPS=true/);

  assert.deepEqual(parseMediaConfig({ MEDIA_DIR: "/tmp/media" }), {
    localDir: "/tmp/media",
    s3: null,
  });
  assert.throws(
    () => parseMediaConfig({ S3_REGION: "eu-central-1" }),
    /S3_BUCKET is required/,
  );
  assert.throws(
    () => parseMediaConfig({ S3_BUCKET: "media" }),
    /S3_REGION is required/,
  );
  assert.throws(
    () =>
      parseMediaConfig({
        S3_BUCKET: "media",
        S3_REGION: "eu-central-1",
        S3_ACCESS_KEY_ID: "key",
      }),
    /must be set together/,
  );
  assert.equal(
    parseMediaConfig({
      S3_BUCKET: "media",
      S3_REGION: "eu-central-1",
    }).s3?.bucket,
    "media",
  );

  // A bad DSN fails boot instead of silently reporting nowhere.
  const sentry = (env: Record<string, string>) => parseSentryConfig(env, "prod");
  assert.deepEqual(sentry({}), { dsn: "", webDsn: "", environment: "prod", tracesSampleRate: 0.2 });
  assert.deepEqual(sentry({
    SENTRY_DSN: " https://key@errors.example.com/1 ",
    SENTRY_WEB_DSN: "http://key@10.0.0.2:8080/sub/2",
    SENTRY_ENVIRONMENT: "staging",
    SENTRY_TRACES_SAMPLE_RATE: "0",
  }), {
    dsn: "https://key@errors.example.com/1",
    webDsn: "http://key@10.0.0.2:8080/sub/2",
    environment: "staging",
    tracesSampleRate: 0,
  });
  for (const dsn of ["errors.example.com/1", "https://errors.example.com/1", "https://key@errors.example.com/", "ftp://key@host/1"]) {
    assert.throws(() => sentry({ SENTRY_DSN: dsn }), /Invalid SENTRY_DSN/);
  }
  for (const rate of ["-0.1", "1.5", "all"]) {
    assert.throws(() => sentry({ SENTRY_TRACES_SAMPLE_RATE: rate }), /Invalid SENTRY_TRACES_SAMPLE_RATE/);
  }

  // The anonymous report: on unless switched off, and a typo never leaves it on.
  const telemetry = (MUSUBI_TELEMETRY?: string, DO_NOT_TRACK?: string) => parseTelemetrySetting({ MUSUBI_TELEMETRY, DO_NOT_TRACK });
  for (const on of [telemetry(), telemetry(""), telemetry("on"), telemetry(" ON "), telemetry("on", "0"), telemetry(undefined, ""), telemetry(undefined, "false")]) {
    assert.deepEqual(on, { on: true });
  }
  for (const off of [telemetry("off"), telemetry(" Off "), telemetry("off", "0"), telemetry("off", "what"), telemetry(undefined, "1"), telemetry("on", "1"), telemetry("on", "true")]) {
    assert.deepEqual(off, { on: false });
  }
  for (const value of ["of", "0", "1", "false", "true", "no", "disabled", "\"off\""]) {
    assert.deepEqual(telemetry(value), { on: false, invalid: "MUSUBI_TELEMETRY" }, value);
  }
  for (const value of ["yes", "2", "off"]) assert.deepEqual(telemetry("on", value), { on: false, invalid: "DO_NOT_TRACK" }, value);

  console.log("config security self-check: OK");
}

void main();
