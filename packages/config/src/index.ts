import dotenv from "dotenv";
import { expand } from "dotenv-expand";
import path from "path";
import { isIP } from "net";
import { fileURLToPath } from "url";
import { parseLogLevel, StructuredLogger, type LogLevel } from "./logger";
import { parseProviderBudgetLimits, parseProviderBudgetNamespace, PROVIDER_BUDGET_CONTINUATION_WINDOW_MS, type ProviderBudgetLimits } from "./provider-budget";
import { parseAndroidAppLinksSha256 } from "./android-app-links";
export { parseProviderBudgetLimits, parseProviderBudgetNamespace, PROVIDER_WAIT_LIMIT_MS } from "./provider-budget";
export { parseAndroidAppLinksSha256 } from "./android-app-links";

export {
  LOG_LEVELS,
  redactLogFields,
  StructuredLogger,
  type LogFields,
  type LogLevel,
  type LogSink,
} from "./logger";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Keep stdout/stderr machine-readable: newer dotenv versions print banners by
// default, which would otherwise break the logger's one-JSON-object-per-line format.
const parsed = dotenv.config({
  path: path.resolve(__dirname, "../../../.env"),
  quiet: true,
});
expand(parsed);

function envOrThrow(key: string) {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing value from ENV on KEY: ${key}`);
  }
  return value;
}

export const ENVIRONMENTS = ["dev", "test", "prod"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export function parseEnvironment(value: string | undefined): Environment {
  if (!ENVIRONMENTS.includes(value as Environment)) {
    throw new Error(
      "Invalid ENVIRONMENT. Expected dev, test, or prod.",
    );
  }
  return value as Environment;
}

const PLACEHOLDER_AUTH_SECRETS = new Set([
  "your_secret_here",
  "change_me",
  "changeme",
  "replace_me",
  "secret",
]);

export function validateAuthSecret(
  environment: Environment,
  value: string | undefined,
) {
  if (environment === "dev" || environment === "test") return;
  const normalized = value?.trim() ?? "";
  if (
    normalized.length < 32 ||
    PLACEHOLDER_AUTH_SECRETS.has(normalized.toLowerCase())
  ) {
    throw new Error(
      "BETTER_AUTH_SECRET must be a non-placeholder value of at least 32 characters outside dev.",
    );
  }
}

export function parseDevAuthCookiePrefix(
  environment: Environment,
  value: string | undefined,
): string | undefined {
  const prefix = value?.trim();
  if (!prefix) return undefined;
  if (environment !== "dev") {
    throw new Error("DEV_AUTH_COOKIE_PREFIX is only supported in dev for browser QA.");
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(prefix)) {
    throw new Error("DEV_AUTH_COOKIE_PREFIX must contain 1–64 letters, digits, underscores, or hyphens.");
  }
  return prefix;
}

/** A switch that is off unless set to true. An empty value counts as unset. The
 * error names the variable and never repeats its value, like every error here. */
export function parseFlag(name: string, value: string | undefined): boolean {
  if (!value || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`Invalid ${name}. Expected true or false.`);
}

/** The port to use, or `unset` when the variable is unset or empty. */
export function parsePort(name: string, value: string | undefined, unset: number): number {
  const text = value?.trim();
  if (!text) return unset;
  const port = /^\d+$/.test(text) ? Number(text) : 0;
  if (port < 1 || port > 65_535) {
    throw new Error(`Invalid ${name}. Expected an integer from 1 to 65535.`);
  }
  return port;
}

// Timers hold at most 2^31-1 ms; a longer interval would fire without a pause.
const MAX_SYNC_INTERVAL_MIN = Math.floor((2 ** 31 - 1) / 60_000);

/** Minutes between scheduled pulls; 0 disables them. Set but empty is refused:
 * it used to disable pulls, which nobody can tell from a forgotten value. */
export function parseExternalSyncInterval(value: string | undefined): number {
  if (value === undefined) return 5;
  const text = value.trim();
  const minutes = /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
  if (!(minutes <= MAX_SYNC_INTERVAL_MIN)) {
    throw new Error(
      `Invalid EXTERNAL_SYNC_INTERVAL_MIN. Expected minutes from 0 to ${MAX_SYNC_INTERVAL_MIN}, such as 5; 0 disables scheduled pulls. Remove the line for the default of 5.`,
    );
  }
  return minutes;
}

/** The key as 64 hexadecimal characters, or empty when no key is set. */
export function parseCaldavEncKey(value: string | undefined): string {
  const key = value?.trim() ?? "";
  if (key && !/^[0-9a-f]{64}$/i.test(key)) {
    throw new Error(
      "Invalid CALDAV_ENC_KEY. Expected 64 hexadecimal characters; generate them with: openssl rand -hex 32. If a longer value has worked until now, keep only its first 64 characters, because a new key cannot read the stored passwords.",
    );
  }
  return key;
}

export type CoreConfig = {
  /** Address of the musubi-syncd node, without a slash at the end. */
  url: string;
  /** Its instance admin key: creates and deletes tenants. Never logged. */
  adminKey: string;
};

/** The musubi-syncd node beside this server, or null when there is none. */
export function parseCoreConfig(
  env: { SYNCD_URL?: string; SYNCD_ADMIN_KEY?: string },
  caldavEncKey: string,
): CoreConfig | null {
  const address = env.SYNCD_URL?.trim() ?? "";
  const adminKey = env.SYNCD_ADMIN_KEY?.trim() ?? "";
  if (!address && !adminKey) return null;
  if (!address || !adminKey) {
    throw new Error("SYNCD_URL and SYNCD_ADMIN_KEY must be set together; leave both empty to run without musubi-syncd.");
  }
  const url = URL.parse(address);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid SYNCD_URL. Expected an http or https address without credentials, such as http://musubi-syncd-internal:8080.");
  }
  // The length musubi-syncd itself asks for.
  if (adminKey.length < 32) {
    throw new Error("Invalid SYNCD_ADMIN_KEY. Expected the MUSUBI_ADMIN_KEY of musubi-syncd, at least 32 characters; generate it with: openssl rand -hex 32.");
  }
  if (!caldavEncKey) {
    throw new Error("SYNCD_URL needs CALDAV_ENC_KEY, which seals the key of each person's data in musubi-syncd. Generate it with: openssl rand -hex 32.");
  }
  return { url: url.href.replace(/\/+$/, ""), adminKey };
}

function parseMetricsPort(value: string | undefined) {
  if (value === undefined) return 9464;

  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(
      "Invalid METRICS_PORT. Expected an integer from 0 to 65535.",
    );
  }
  return port;
}

export const EXTERNAL_DELIVERY_RECOVERY_MODES = [
  "independent",
  "legacy",
  "disabled",
] as const;
export type ExternalDeliveryRecoveryMode =
  (typeof EXTERNAL_DELIVERY_RECOVERY_MODES)[number];

export function parseExternalDeliveryRecoveryMode(
  value: string | undefined,
): ExternalDeliveryRecoveryMode {
  if (value === undefined) return "independent";
  if (!EXTERNAL_DELIVERY_RECOVERY_MODES.includes(value as ExternalDeliveryRecoveryMode)) {
    throw new Error(
      "Invalid EXTERNAL_DELIVERY_RECOVERY_MODE. Expected independent, legacy, or disabled.",
    );
  }
  return value as ExternalDeliveryRecoveryMode;
}

/** Only an explicit false disables new immutable v1 admission. Reject typos
 * rather than silently selecting a different persisted operation format. */
export function parseSyncOperationV1EncoderEnabled(value: string | undefined): boolean {
  if (value === undefined || value === "true") return true;
  if (value === "false") return false;
  throw new Error("Invalid SYNC_OPERATION_V1_ENCODER_ENABLED. Expected true or false.");
}

type SentryConfig = {
  // Where the API reports. Empty keeps every Sentry SDK in this process off.
  dsn: string;
  // Handed to browsers by GET /api/v1/server. A DSN only authorizes sending
  // events, so it is public by design; empty means the web app reports nothing.
  webDsn: string;
  environment: string;
  tracesSampleRate: number;
};

function parseDsn(name: string, value: string | undefined) {
  const dsn = value?.trim() ?? "";
  if (!dsn) return "";
  let url: URL | undefined;
  try { url = new URL(dsn); } catch { /* reported below */ }
  if (!url || !/^https?:$/.test(url.protocol) || !url.username || !/^\/.*\d+$/.test(url.pathname)) {
    throw new Error(`Invalid ${name}. Expected a DSN like https://<key>@errors.example.com/<project-id>.`);
  }
  return dsn;
}

export function parseSentryConfig(
  env: Record<string, string | undefined>,
  environment: Environment,
): SentryConfig {
  const rate = env.SENTRY_TRACES_SAMPLE_RATE?.trim();
  const tracesSampleRate = rate ? Number(rate) : 0.2;
  if (!Number.isFinite(tracesSampleRate) || tracesSampleRate < 0 || tracesSampleRate > 1) {
    throw new Error("Invalid SENTRY_TRACES_SAMPLE_RATE. Expected a number from 0 to 1.");
  }
  return {
    dsn: parseDsn("SENTRY_DSN", env.SENTRY_DSN),
    webDsn: parseDsn("SENTRY_WEB_DSN", env.SENTRY_WEB_DSN),
    environment: env.SENTRY_ENVIRONMENT?.trim() || environment,
    tracesSampleRate,
  };
}

export type TelemetrySetting = {
  /** Whether the operator allows the anonymous daily report to the Musubi project. */
  on: boolean;
  /** The variable whose value was not understood; it switches the report off. */
  invalid?: "MUSUBI_TELEMETRY" | "DO_NOT_TRACK";
};

/** On unless switched off. A value that is not understood means off: a typo in
 * "off" must not leave it on. Not an error that stops the boot. */
export function parseTelemetrySetting(env: Record<string, string | undefined>): TelemetrySetting {
  const setting = env.MUSUBI_TELEMETRY?.trim().toLowerCase() ?? "";
  const doNotTrack = env.DO_NOT_TRACK?.trim().toLowerCase() ?? "";
  if (!["", "on", "off"].includes(setting)) return { on: false, invalid: "MUSUBI_TELEMETRY" };
  if (setting === "off") return { on: false };
  if (!["", "0", "1", "true", "false"].includes(doNotTrack)) return { on: false, invalid: "DO_NOT_TRACK" };
  return { on: doNotTrack !== "1" && doNotTrack !== "true" };
}

type APIConfig = {
  androidAppLinksSha256: string[];
  providerBudgetLimits: ProviderBudgetLimits;
  providerBudgetContinuationWindowMs: number;
  providerBudgetNamespace: string;
  // Default-on immutable admission; explicit false retains legacy admission.
  syncOperationV1EncoderEnabled: boolean;
  // Opt-in until both editors and the release compatibility gate are ready.
  eventTimeEditsEnabled: boolean;
  icloudPersonalContentWritesEnabled: boolean;
  providerReminderEditsEnabled: boolean;
  caldavAlarmEditsEnabled: boolean;
  googleAvailabilityEnabled: boolean;
  providerRsvpEditsEnabled: boolean;
  icloudRsvpEditsEnabled: boolean;
  icloudOrganizerCreateEnabled: boolean;
  providerOrganizerEditsEnabled: boolean;
    caldavOrganizerEditsEnabled: boolean;
  port: number;
  environment: Environment;
  url: string;
  // Minutes between scheduled external-provider syncs (Google/CalDAV polling
  // → SSE broadcast). 0 disables scheduled pulls.
  externalSyncIntervalMin: number;
  // Recovery of already accepted event/task/move intents runs independently by
  // default. legacy retains the historical pull-interval-controlled switch.
  externalDeliveryRecoveryMode: ExternalDeliveryRecoveryMode;
  logLevel: LogLevel;
  // Separate internal listener; 0 disables Prometheus metrics.
  metricsPort: number;
  // Public proxies in front of this server (TRUSTED_PROXIES), trusted besides
  // private and loopback addresses to name the client. See parseTrustedProxies.
  trustedProxies: string[];
};

type DBConfig = {
  databaseUrl: string;
};

type S3Config = {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle: boolean;
};

type MediaConfig = {
  localDir: string;
  s3: S3Config | null;
};

type SMTPConfig = {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
};

type SocialConfig = {
  googleWebClientID: string;
  googleIOSClientID: string;
  googleClientSecret: string;
  appleClientID: string;
  // Apple Developer Team ID (10 chars) — used to build the apple-app-site-
  // association file for iOS universal links (seamless invite opening), and as
  // the issuer of the signed secret the browser flow needs.
  appleTeamID: string;
  // Sign in with Apple in a BROWSER is a different registration from the app's:
  // a Services ID plus a .p8 key, from which the server signs a short-lived
  // secret (see packages/auth apple_secret.ts). Empty → no Apple button on the
  // web, which is the state every install starts in.
  appleServicesID: string;
  appleKeyID: string;
  applePrivateKey: string;
  microsoftClientID: string;
  microsoftClientSecret: string;
  // Entra tenant: "common" (any account incl. personal) unless self-hosting
  // inside a single organization.
  microsoftTenantID: string;
};

// Web Push (VAPID). OPTIONAL, like SMTP: a server without keys simply never
// pushes, and every client keeps its own in-tab reminders. Generate a pair with
// `npx web-push generate-vapid-keys` — they identify THIS server to the browser
// vendors' push services, so they are per-install and the private one is a
// secret.
type PushConfig = {
  vapidPublicKey: string;
  vapidPrivateKey: string;
  // "mailto:you@example.com" or an https URL. Push services require a way to
  // contact whoever is sending, and reject a subject that is neither.
  vapidSubject: string;
};

type SecurityConfig = {
  // Browser QA isolation only: Expo clients still expect Better Auth's default.
  devAuthCookiePrefix: string | undefined;
  caldavEncKey: string;
  // Refuse sign-in until the address is confirmed. Off by default: a private
  // instance among people who know each other gains nothing from it, and a
  // server with no SMTP would lock every new account out. On for anything with
  // open registration, where an unconfirmed address is a stranger's typo at
  // best and someone else's inbox at worst.
  requireEmailVerification: boolean;
  // null: anyone may create an account. A list: only these addresses and
  // "@domain" entries may; empty means nobody. See parseSignUpAllowlist.
  signUpAllowlist: string[] | null;
  // Federation gateway SSRF guard: private/loopback targets are refused by
  // default. Self-hosters federating two servers on a LAN (or one box) must
  // opt in explicitly. Auto-enabled only for the two-server dev setup.
  federationAllowPrivateHosts: boolean;
};

type Config = {
  api: APIConfig;
  core: CoreConfig | null;
  db: DBConfig;
  media: MediaConfig;
  push: PushConfig;
  sentry: SentryConfig;
  smtp: SMTPConfig;
  social: SocialConfig;
  security: SecurityConfig;
  telemetry: TelemetrySetting;
};

const environment = parseEnvironment(process.env.ENVIRONMENT);
validateAuthSecret(environment, process.env.BETTER_AUTH_SECRET);

const dbConfig: DBConfig = {
  databaseUrl: envOrThrow("DATABASE_URL"),
};

export function parseMediaConfig(
  env: Record<string, string | undefined>,
): MediaConfig {
  const bucket = env.S3_BUCKET?.trim() ?? "";
  const region = env.S3_REGION?.trim() ?? "";
  const endpoint = env.S3_ENDPOINT?.trim() || undefined;
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim() || undefined;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim() || undefined;

  if (!bucket) {
    if (region || endpoint || accessKeyId || secretAccessKey) {
      throw new Error(
        "S3_BUCKET is required when any S3 setting is configured.",
      );
    }
    return {
      localDir:
        env.MEDIA_DIR?.trim() || path.resolve(process.cwd(), "data/media"),
      s3: null,
    };
  }
  if (!region) throw new Error("S3_REGION is required when S3_BUCKET is set.");
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    throw new Error(
      "S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together.",
    );
  }

  return {
    localDir:
      env.MEDIA_DIR?.trim() || path.resolve(process.cwd(), "data/media"),
    s3: {
      bucket,
      region,
      endpoint,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: parseFlag("S3_FORCE_PATH_STYLE", env.S3_FORCE_PATH_STYLE),
    },
  };
}

const mediaConfig = parseMediaConfig(process.env);

const apiConfig: APIConfig = {
  androidAppLinksSha256: parseAndroidAppLinksSha256(process.env.ANDROID_APP_LINKS_SHA256),
  // Upgrade every deployed consumer before accepting the new v1 format.
  syncOperationV1EncoderEnabled: parseSyncOperationV1EncoderEnabled(process.env.SYNC_OPERATION_V1_ENCODER_ENABLED),
  eventTimeEditsEnabled: parseFlag("EVENT_TIME_EDITS_ENABLED", process.env.EVENT_TIME_EDITS_ENABLED),
  icloudPersonalContentWritesEnabled: parseFlag("ICLOUD_PERSONAL_CONTENT_WRITES_ENABLED", process.env.ICLOUD_PERSONAL_CONTENT_WRITES_ENABLED),
  providerReminderEditsEnabled: parseFlag("PROVIDER_REMINDER_EDITS_ENABLED", process.env.PROVIDER_REMINDER_EDITS_ENABLED),
  caldavAlarmEditsEnabled: parseFlag("CALDAV_ALARM_EDITS_ENABLED", process.env.CALDAV_ALARM_EDITS_ENABLED),
  googleAvailabilityEnabled: parseFlag("GOOGLE_AVAILABILITY_ENABLED", process.env.GOOGLE_AVAILABILITY_ENABLED),
  providerRsvpEditsEnabled: parseFlag("PROVIDER_RSVP_EDITS_ENABLED", process.env.PROVIDER_RSVP_EDITS_ENABLED),
  icloudRsvpEditsEnabled: parseFlag("ICLOUD_RSVP_EDITS_ENABLED", process.env.ICLOUD_RSVP_EDITS_ENABLED),
  icloudOrganizerCreateEnabled: parseFlag("ICLOUD_ORGANIZER_CREATE_ENABLED", process.env.ICLOUD_ORGANIZER_CREATE_ENABLED),
  providerOrganizerEditsEnabled: parseFlag("PROVIDER_ORGANIZER_EDITS_ENABLED", process.env.PROVIDER_ORGANIZER_EDITS_ENABLED),
  caldavOrganizerEditsEnabled: parseFlag("CALDAV_ORGANIZER_EDITS_ENABLED", process.env.CALDAV_ORGANIZER_EDITS_ENABLED),
  port: parsePort("API_SERVER_PORT", process.env.API_SERVER_PORT, 7531),
  environment,
  url: envOrThrow("BETTER_AUTH_URL"),
  externalSyncIntervalMin: parseExternalSyncInterval(process.env.EXTERNAL_SYNC_INTERVAL_MIN),
  externalDeliveryRecoveryMode: parseExternalDeliveryRecoveryMode(
    process.env.EXTERNAL_DELIVERY_RECOVERY_MODE,
  ),
  providerBudgetLimits: parseProviderBudgetLimits(process.env.EXTERNAL_PROVIDER_BUDGETS_JSON),
  providerBudgetContinuationWindowMs: PROVIDER_BUDGET_CONTINUATION_WINDOW_MS,
  providerBudgetNamespace: parseProviderBudgetNamespace(process.env.EXTERNAL_PROVIDER_BUDGET_NAMESPACE),
  logLevel: parseLogLevel(process.env.LOG_LEVEL ?? "info"),
  metricsPort: parseMetricsPort(process.env.METRICS_PORT),
  trustedProxies: parseTrustedProxies(process.env.TRUSTED_PROXIES),
};

// A half-configured key pair is worse than none: the server would advertise a
// public key the browser subscribes with, then fail every send with a signature
// error nobody sees. Both or neither.
function readPushConfig(): PushConfig {
  const vapidPublicKey = process.env.VAPID_PUBLIC_KEY ?? "";
  const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY ?? "";
  const vapidSubject = process.env.VAPID_SUBJECT ?? "";

  if (Boolean(vapidPublicKey) !== Boolean(vapidPrivateKey)) {
    throw new Error(
      "VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together — one without the other advertises push this server cannot send.",
    );
  }
  if (vapidPublicKey && !/^(mailto:|https:\/\/)/.test(vapidSubject)) {
    throw new Error(
      "VAPID_SUBJECT must be a mailto: address or an https URL — push services reject anything else.",
    );
  }

  return { vapidPrivateKey, vapidPublicKey, vapidSubject };
}

const pushConfig = readPushConfig();

// SMTP + Google are OPTIONAL — the API boots without them so local dev doesn't
// need mail or OAuth set up. The features that use them fail/verify at call time
// (password-reset send, Google sign-in & Calendar sync) rather than at boot.
const smtpConfig: SMTPConfig = {
  host: process.env.SMTP_HOST ?? "",
  port: parsePort("SMTP_PORT", process.env.SMTP_PORT, 0), // 0: the mail client picks its default
  user: process.env.SMTP_USER ?? "",
  pass: process.env.SMTP_PASS ?? "",
  from: process.env.FROM_EMAIL ?? "",
};

const socialConfig: SocialConfig = {
  googleIOSClientID: process.env.GOOGLE_IOS_CLIENT_ID ?? "",
  googleWebClientID: process.env.GOOGLE_WEB_CLIENT_ID ?? "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  appleClientID: process.env.APPLE_CLIENT_ID ?? "",
  appleTeamID: process.env.APPLE_TEAM_ID ?? "",
  appleServicesID: process.env.APPLE_SERVICES_ID ?? "",
  appleKeyID: process.env.APPLE_KEY_ID ?? "",
  applePrivateKey: process.env.APPLE_PRIVATE_KEY ?? "",
  microsoftClientID: process.env.MICROSOFT_CLIENT_ID ?? "",
  microsoftClientSecret: process.env.MICROSOFT_CLIENT_SECRET ?? "",
  microsoftTenantID: process.env.MICROSOFT_TENANT_ID ?? "common",
};

function parseRequireEmailVerification() {
  const required = parseFlag("REQUIRE_EMAIL_VERIFICATION", process.env.REQUIRE_EMAIL_VERIFICATION);
  // Fail at boot rather than at the first sign-up. This combination cannot serve
  // anyone: the account is created, the confirmation never arrives, and the
  // person can never sign in — a state no error message at the door explains.
  if (required && !smtpConfig.host) {
    throw new Error(
      "REQUIRE_EMAIL_VERIFICATION=true needs SMTP_HOST — without mail nobody could ever confirm an address.",
    );
  }
  return required;
}

/** TRUSTED_PROXIES lists addresses and CIDR ranges ("173.245.48.0/20
 * 2400:cb00::/32"), separated by spaces or commas, of public proxies, such as a
 * CDN, that this server may believe about the client's address. A typo fails
 * boot rather than being dropped. A range wider than /8 (IPv4) or /16 (IPv6)
 * is refused: no proxy needs it, and 0.0.0.0/1 with 128.0.0.0/1 would trust
 * every address. */
export function parseTrustedProxies(value: string | undefined): string[] {
  const entries = (value ?? "").split(/[\s,]+/).filter(Boolean);
  for (const [index, entry] of entries.entries()) {
    const [address, prefix, ...rest] = entry.split("/");
    const family = isIP(address ?? "");
    const bits = family === 4 ? 32 : 128;
    const narrowest = family === 4 ? 8 : 16;
    const valid = family !== 0 && rest.length === 0
      && (prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) <= bits));
    if (!valid) throw new Error(`Invalid TRUSTED_PROXIES entry ${index + 1}. Expected an IP address or a CIDR range.`);
    if (prefix !== undefined && Number(prefix) < narrowest) {
      throw new Error(`TRUSTED_PROXIES entry ${index + 1} is wider than /${narrowest}. Name the proxies, not the internet.`);
    }
  }
  return entries;
}

/** DISABLE_SIGNUPS closes registration; SIGNUP_ALLOWED_EMAILS lists the
 * addresses ("a@b.cz") and domains ("@b.cz") still let in. Typos fail boot:
 * a mistyped flag would otherwise leave a server open that its operator closed. */
export function parseSignUpAllowlist(
  disabled: string | undefined,
  allowed: string | undefined,
): string[] | null {
  const closed = parseFlag("DISABLE_SIGNUPS", disabled);
  const entries = (allowed ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  for (const [index, entry] of entries.entries()) {
    if (!/^[^\s@]*@[^\s@]+$/.test(entry)) {
      throw new Error(`Invalid SIGNUP_ALLOWED_EMAILS entry ${index + 1}. Expected name@domain or @domain.`);
    }
  }
  if (!closed) {
    if (entries.length) {
      throw new Error("SIGNUP_ALLOWED_EMAILS only applies with DISABLE_SIGNUPS=true.");
    }
    return null;
  }
  return entries;
}

export function isSignUpAllowed(allowlist: string[] | null, email: string): boolean {
  if (allowlist === null) return true;
  const address = email.trim().toLowerCase();
  return allowlist.some((entry) =>
    entry.startsWith("@") ? address.endsWith(entry) : address === entry,
  );
}

/**
 * Domain of the generated addresses of accounts from other Musubi servers. It is
 * under the reserved `.invalid` (RFC 2606), so no mailbox can exist on it.
 */
export const FEDERATED_DOMAIN = "@federated.invalid";

/** Never a local account's address, contact data or a mail recipient. */
export function isFederatedAddress(email: string): boolean {
  return email.trim().toLowerCase().endsWith(FEDERATED_DOMAIN);
}

const securityConfig: SecurityConfig = {
  devAuthCookiePrefix: parseDevAuthCookiePrefix(environment, process.env.DEV_AUTH_COOKIE_PREFIX),
  caldavEncKey: parseCaldavEncKey(process.env.CALDAV_ENC_KEY),
  requireEmailVerification: parseRequireEmailVerification(),
  signUpAllowlist: parseSignUpAllowlist(
    process.env.DISABLE_SIGNUPS,
    process.env.SIGNUP_ALLOWED_EMAILS,
  ),
  federationAllowPrivateHosts:
    parseFlag("FEDERATION_ALLOW_PRIVATE_HOSTS", process.env.FEDERATION_ALLOW_PRIVATE_HOSTS) ||
    environment === "dev",
};

export const config: Config = {
  api: apiConfig,
  core: parseCoreConfig(process.env, securityConfig.caldavEncKey),
  db: dbConfig,
  media: mediaConfig,
  push: pushConfig,
  sentry: parseSentryConfig(process.env, environment),
  smtp: smtpConfig,
  social: socialConfig,
  security: securityConfig,
  telemetry: parseTelemetrySetting(process.env),
};

// One process-wide logger shared by the API and its server-side packages.
// AsyncLocalStorage lets request middleware attach correlation fields once and
// have them appear in deeper auth/sync logs without threading ids everywhere.
export const logger = new StructuredLogger(apiConfig.logLevel);
