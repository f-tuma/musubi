// What a full local run consists of: the jobs of quality.yml and
// ios-widgets.yml, each with its steps from steps.sh. plan.test.mjs fails when
// a workflow and this plan stop agreeing.
//
// `cpus` and `memoryGb` cap a job as a whole and are what the scheduler adds
// up. The job's PostgreSQL (`postgres`) and the container its steps start
// (`service`) take their share of that, the steps' own container the rest. Only
// image builds escape the cap: they run inside the Docker daemon. Steps run in order even after a failure, except those that `need` a step
// that did not pass. A step's `minutes`, 5 unless it says otherwise, are at
// least twice what it normally takes; a step that exceeds them has hung.
// `fast` steps are the seconds-long ones that `--fast` runs.

// `evidence` is kept with the logs, `failureEvidence` only when the job failed;
// both are relative to the job's directory (`checkout` and RUNNER_TEMP, `temp`).

export const POSTGRES_IMAGE = "postgres:17-alpine";

// Runs before every job, which gets its own copy of the installed checkout.
export const install = {
  id: "install",
  name: "Dependencies",
  install: true, cpus: 4, memoryGb: 6,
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
].map(name => `temp/${name}`);
const SHARDS = [1, 2, 3, 4];

const databaseJob = shard => ({
  id: `integration-${shard}`,
  name: `Database integration (${shard}/4)`,
  cpus: 2, memoryGb: 5, postgres: { cpus: 1, memoryGb: 2 },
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
  cpus: 3, memoryGb: 5, evidence: ["temp/ci-web"], failureEvidence: ["checkout/apps/web/test-results"],
  steps: [
    browser,
    step("shard-planner", "Shard planner tests"),
    step(`web-shard ${shard}/4`, "Playwright tests", { needs: ["browser"], minutes: 25 }),
  ],
});

const imageJob = (id, label, dockerfile) => ({
  id: `docker-${id}`,
  name: `Build ${label} image`,
  cpus: 2, memoryGb: 2, docker: true, dependencies: false,
  steps: [step(`image ${id} ${dockerfile}`, `Build ${dockerfile} for linux/amd64`, { minutes: 15 })],
});

const NO_ARM = "needs a native ARM64 machine: this one is x86-64 without emulation, and QEMU crashes during `pnpm deploy`";
const armImageJob = (id, label, dockerfile) => ({
  id: `docker-${id}-arm64`,
  name: `Build ${label} (arm64) image`,
  steps: [step(`image ${id} ${dockerfile}`, `Build ${dockerfile} for linux/arm64`, { notRun: NO_ARM })],
});

const NO_XCODE = "needs macOS with Xcode 26.6";

// Longest first: the scheduler starts them in this order.
export const jobs = [
  {
    id: "android-system-bars",
    name: "Android system bars",
    cpus: 4, memoryGb: 10, android: true,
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
    cpus: 4, memoryGb: 8,
    steps: [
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
    cpus: 3, memoryGb: 5, docker: true, service: { cpus: 1, memoryGb: 1 }, needs: ["docker-web"],
    failureEvidence: ["checkout/apps/web/test-results"],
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
    cpus: 2, memoryGb: 3, docker: true, postgres: { cpus: 0.5, memoryGb: 1 }, service: { cpus: 1, memoryGb: 1 }, dependencies: false, needs: ["docker-api"],
    steps: [
      step("api-start", "Start the API"),
      step("api-healthy", "Wait for the container to report healthy", { needs: ["api-start"] }),
      step("api-identity", "Serves its identity to clients", { needs: ["api-healthy"] }),
      step("api-metrics", "Exposes metrics on the scrape port", { needs: ["api-healthy"] }),
    ],
  },
  {
    id: "storybook",
    name: "Component interaction and accessibility",
    cpus: 3, memoryGb: 5,
    steps: [browser, step("storybook", "Storybook tests", { needs: ["browser"], minutes: 10 })],
  },
  {
    id: "bundle",
    name: "Client bundle secret scan",
    cpus: 2, memoryGb: 4,
    steps: [step("bundle-scan", "Build with canaries and scan")],
  },
  {
    id: "observability",
    name: "Observability",
    cpus: 2, memoryGb: 3, docker: true, service: { cpus: 1, memoryGb: 1 },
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
    cpus: 2, memoryGb: 3,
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
    cpus: 2, memoryGb: 3,
    steps: [
      step("apple-toolchain", "Verify Apple toolchain", { notRun: NO_XCODE }),
      step("ios-storage", "Native storage and action invariants", { notRun: `${NO_XCODE}: the widget store uses App Group containers and NSFileCoordinator, which Linux Foundation lacks` }),
      step("ios-prebuild", "Generate native project"),
      step("ios-plugin", "Verify target, embedding and idempotency", { needs: ["ios-prebuild"] }),
      step("ios-extension", "Compile release extension", { notRun: NO_XCODE }),
      step("ios-pods", "Install native pods", { notRun: "needs macOS with CocoaPods" }),
      step("ios-app", "Compile app and Expo module with embedded extension", { notRun: NO_XCODE }),
    ],
  },
];
