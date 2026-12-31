// What a full local run consists of: the jobs of quality.yml and
// ios-widgets.yml, each with its steps from steps.sh. plan.test.mjs fails when
// a workflow and this plan stop agreeing.
//
// Steps run in order even after a failure, except those that `need` a step that
// did not pass. A step's `minutes`, 5 unless it says otherwise, are at least
// twice what it normally takes; a step that exceeds them has hung. `fast` steps
// are the seconds-long ones that `--fast` runs. `playwright` names the JSON
// report that says which tests a step retried. `localOnly` marks a step GitHub
// has no step for, because another one there already covers it. What this machine cannot run is
// not decided here but in run.mjs.
//
// `evidence` is kept with the logs. Its paths are relative to the job's
// directory (`checkout` and RUNNER_TEMP, `temp`).

export const POSTGRES_IMAGE = "postgres:17-alpine";

// Runs before every job, which gets its own copy of the installed checkout.
export const install = {
  id: "install",
  name: "Dependencies",
  install: true,
  steps: [{ id: "install", args: [], name: "pnpm install --frozen-lockfile", needs: [], minutes: 15 }],
};

const step = (id, name, options = {}) => {
  const [command, ...args] = id.split(" ");
  return { id: command, args, name, needs: [], fast: false, minutes: 5, ...options };
};
const fast = { fast: true };
const browser = step("browser", "Install pinned Playwright Chromium", { minutes: 10 });
const CONFORMANCE_EVIDENCE = [
  "sync-alpha/package-receipt.json",
  "sync-alpha-deterministic.json", "sync-alpha-deterministic.json.conformance.json",
  "sync-alpha-reference-db.json", "sync-alpha-reference-db.json.conformance.json",
  "sync-alpha-host-compat.json",
  // The redacted output of failed cases, the only place their reason is kept.
  "sync-alpha-deterministic.json.conformance.json.output", "sync-alpha-reference-db.json.conformance.json.output",
  "sync-alpha-host-compat.json.output",
].map(name => `temp/${name}`);
const SHARDS = [1, 2, 3, 4];

const databaseJob = shard => ({
  id: `integration-${shard}`,
  name: `Database integration (${shard}/4)`,
  postgres: true,
  evidence: ["temp/ci-db", ...(shard === 1 ? CONFORMANCE_EVIDENCE : [])],
  steps: [
    step("db-migrate", "Apply migrations to an empty database"),
    step("shard-planner", "Shard planner tests", shard === 1 ? fast : {}),
    step(`db-shard ${shard}/4`, "Database suites", { needs: ["db-migrate"], minutes: 25 }),
    ...(shard === 1 ? [step("conformance", "Frozen standalone candidate and installed conformance", { needs: ["db-migrate"], minutes: 25 })] : []),
  ],
});

const webJob = shard => ({
  id: `e2e-${shard}`,
  name: `Web end-to-end (${shard}/4)`,
  evidence: ["temp/ci-web", "checkout/apps/web/test-results"],
  steps: [
    browser,
    step("shard-planner", "Shard planner tests"),
    step(`web-shard ${shard}/4`, "Playwright tests", { needs: ["browser"], minutes: 25, playwright: "temp/ci-web/web-results.json" }),
  ],
});

const imageJob = (id, label, dockerfile) => ({
  id: `docker-${id}`,
  name: `Build ${label} image`,
  docker: true, dependencies: false,
  steps: [step(`image ${id} ${dockerfile}`, `Build ${dockerfile} for linux/amd64`, { minutes: 15 })],
});

const armImageJob = (id, label, dockerfile) => ({
  id: `docker-${id}-arm64`,
  name: `Build ${label} (arm64) image`,
  steps: [step(`image ${id} ${dockerfile}`, `Build ${dockerfile} for linux/arm64`)],
});

// Longest first: the scheduler starts them in this order.
export const jobs = [
  {
    id: "android-system-bars",
    name: "Android system bars",
    android: true,
    evidence: ["temp/android-ci", "checkout/apps/client/android/build/reports/profile", "checkout/apps/client/android/app/build/reports/musubi-system-bars.json"],
    steps: [
      step("android-scanner", "Verify artifact scanner and native cutout compatibility", fast),
      step("android-prebuild", "Generate Android project"),
      step("android-build", "Build native APK and AAB with system bar verification", { needs: ["android-prebuild"], minutes: 35 }),
      step("android-dex", "Verify shipped DEX", { needs: ["android-build"] }),
    ],
  },
  ...SHARDS.map(databaseJob),
  {
    id: "verify",
    name: "Typecheck, test, lint, docs, and migrations",
    steps: [
      // `pnpm check` holds this one too; on its own it is quick enough for `--fast`.
      step("texts", "Texts are in the catalogue and every translation is complete", { ...fast, localOnly: true }),
      step("check", "pnpm check", { minutes: 25 }),
      step("migrations-committed", "Verify generated migrations are committed"),
    ],
  },
  ...SHARDS.map(webJob),
  imageJob("web", "web", "apps/web/Dockerfile"),
  imageJob("api", "API", "apps/api/Dockerfile"),
  imageJob("docs", "docs", "packages/docs/Dockerfile"),
  {
    id: "web-smoke",
    name: "Web production container boots in Chromium",
    docker: true, needs: ["docker-web"],
    evidence: ["checkout/apps/web/test-results"],
    steps: [
      browser,
      step("web-start", "Start the production web container"),
      step("web-healthy", "Wait for the container to report healthy", { needs: ["web-start"] }),
      step("web-production", "Production browser tests", { needs: ["browser", "web-healthy"] }),
    ],
  },
  {
    id: "smoke",
    name: "API container boots and serves",
    docker: true, postgres: true, dependencies: false, needs: ["docker-api"],
    steps: [
      step("api-start", "Start the API"),
      step("api-healthy", "Wait for the container to report healthy", { needs: ["api-start"] }),
      step("api-identity", "Serves its identity to clients", { needs: ["api-healthy"] }),
      step("api-metrics", "Exposes metrics on the scrape port", { needs: ["api-healthy"] }),
    ],
  },
  {
    id: "radicale",
    name: "Task round trip through Radicale",
    docker: true, postgres: true,
    evidence: ["checkout/apps/web/test-results"],
    steps: [
      browser,
      step("radicale-start", "Start Radicale"),
      step("radicale-healthy", "Wait for Radicale to report healthy", { needs: ["radicale-start"] }),
      step("radicale-round-trip", "Edit a task through the app, the API and CalDAV", { needs: ["browser", "radicale-healthy"] }),
    ],
  },
  {
    id: "storybook",
    name: "Component interaction and accessibility",
    steps: [browser, step("storybook", "Storybook tests", { needs: ["browser"], minutes: 10 })],
  },
  {
    id: "bundle",
    name: "Client bundle secret scan",
    steps: [step("bundle-scan", "Build with canaries and scan")],
  },
  {
    id: "observability",
    name: "Observability",
    docker: true,
    steps: [
      step("metrics", "Metrics read by dashboards and alerts still exist", fast),
      step("logs", "Logs stay parseable and redact credentials", fast),
      step("alert-rules", "Alert rules load", fast),
      step("prometheus-config", "Prometheus configuration loads", fast),
    ],
  },
  {
    id: "compat",
    name: "Old client compatibility",
    steps: [
      step("compat-wire", "Wire contract", fast),
      step("compat-routes", "Route contract", fast),
      step("compat-realtime", "Realtime frame contract", fast),
    ],
  },
  armImageJob("api", "API", "apps/api/Dockerfile"),
  armImageJob("web", "web", "apps/web/Dockerfile"),
  {
    id: "ios-widgets",
    name: "WidgetKit and iOS bridge",
    steps: [
      step("apple-toolchain", "Verify Apple toolchain"),
      step("ios-storage", "Native storage and action invariants"),
      step("ios-prebuild", "Generate native project"),
      step("ios-plugin", "Verify target, embedding and idempotency", { needs: ["ios-prebuild"] }),
      step("ios-extension", "Compile release extension"),
      step("ios-pods", "Install native pods"),
      step("ios-app", "Compile app and Expo module with embedded extension"),
    ],
  },
];
