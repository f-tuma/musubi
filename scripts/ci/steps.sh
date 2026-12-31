# Sourced by scripts/ci.sh. One function per check, named step_<id>.
#
# Contract with the caller, a GitHub runner or scripts/ci/run.mjs: CI=true,
# GITHUB_WORKSPACE, GITHUB_SHA and RUNNER_TEMP are set, dependencies are
# installed, and jobs that need PostgreSQL find an empty one on localhost:5432.
#
# scripts/ci/run.mjs also sets CI_RUN_ID, CI_CONTAINER_ARGS and
# CI_HOST_WORKSPACE, because its jobs share one Docker daemon.

readonly database_url=postgresql://postgres:postgres@localhost:5432/musubi
readonly api_container="musubi-api${CI_RUN_ID:+-$CI_RUN_ID}"
readonly web_container="musubi-web-smoke${CI_RUN_ID:+-$CI_RUN_ID}"
readonly radicale_container="musubi-radicale${CI_RUN_ID:+-$CI_RUN_ID}"
readonly image_tag="smoke${CI_RUN_ID:+-$CI_RUN_ID}"

# @musubi/config reads the root .env at import time, which a clean checkout
# does not have; anything that imports it needs these three instead.
use_test_environment() {
  export DATABASE_URL=$database_url ENVIRONMENT=test BETTER_AUTH_URL=http://localhost:7531
}

use_database_environment() {
  use_test_environment
  # A throwaway key for the CalDAV password encryption the federation gateway
  # suite exercises. Never a real one: the database dies with the job.
  export CALDAV_ENC_KEY=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef
  # The gateway suite stands up a fake peer on 127.0.0.1, which the SSRF guard
  # refuses by default. Opting in is what the guard is designed for.
  export FEDERATION_ALLOW_PRIVATE_HOSTS=true
}

step_install() { pnpm install --frozen-lockfile; }

# --- Android system bars -----------------------------------------------------

step_android_scanner() {
  python3 -m unittest discover -s scripts -p test_android_system_bars.py
  python3 -m unittest discover -s scripts -p test_android_ci_report.py
  python3 -m unittest discover -s scripts -p test_android_ci_workflow_metadata.py
  python3 -m unittest discover -s scripts -p test_android_ci_toolchain.py
  python3 -m unittest discover -s scripts -p test_android_ci_toolchain_observer.py
}

step_android_prebuild() {
  mkdir -p "$RUNNER_TEMP/android-ci"
  EXPO_NO_DOTENV=1 pnpm --filter @musubi/client exec expo prebuild --platform android --no-install
}

# Exercises device and emulator ABIs within a runner's memory budget. Store
# builds retain the full production ABI set.
step_android_build() {
  export EXPO_NO_DOTENV=1 MUSUBI_ANDROID_TOOLCHAIN_INPUT="$RUNNER_TEMP/android-toolchain-input.json"
  cd apps/client/android
  date +%s%3N > "$RUNNER_TEMP/android-ci/build.start"
  trap 'date +%s%3N > "$RUNNER_TEMP/android-ci/build.end"' EXIT
  JAVA_HOME="$JAVA_HOME_17_X64" ./gradlew :app:assembleRelease :app:bundleRelease \
    -PreactNativeArchitectures=arm64-v8a,x86_64 --max-workers=2 --no-daemon --console=plain \
    --build-cache --profile --init-script "$GITHUB_WORKSPACE/scripts/android-ci-toolchain.init.gradle" \
    2>&1 | tee "$RUNNER_TEMP/android-ci/gradle.log"
}

step_android_dex() {
  local outputs=apps/client/android/app/build/outputs dexdump="$ANDROID_HOME/build-tools/36.0.0/dexdump"
  python3 scripts/verify-android-system-bars.py "$outputs/apk/release/app-release.apk" --dexdump "$dexdump"
  python3 scripts/verify-android-system-bars.py "$outputs/bundle/release/app-release.aab" --dexdump "$dexdump"
}

# --- Old client compatibility ------------------------------------------------
# Three checks, one question: can a phone build that shipped months ago still
# talk to this server? It cannot be patched (there is no OTA channel), so a
# break here is permanent for everyone who has not updated. They run inside
# `pnpm check` too; a job with this name says "you broke the released app"
# without anyone opening a log.

# The shape of every document that crosses the wire, against the shape promised
# in packages/types/contracts/wire.json.
step_compat_wire() { use_test_environment; pnpm --filter @musubi/types test; }

# The addresses those documents travel to. A renamed route is invisible to
# every schema check and to the type system, and is a 404 on every phone.
step_compat_routes() { node scripts/check-routes.mjs; }

# The live-update frames. `type` is a bare string on both ends, so a rename
# compiles, deploys, and silently stops the calendar updating.
step_compat_realtime() { node scripts/check-realtime.mjs; }

# --- Observability -----------------------------------------------------------
# Observability fails quietly by nature: a dashboard whose metric was renamed
# draws an empty graph that looks like a healthy system, and an alert whose
# metric was renamed never fires.

# Every series ops/grafana and ops/prometheus read still exists, and the HTTP
# labels stay bounded and free of tokens.
step_metrics() { use_test_environment; pnpm --filter @musubi/api exec tsx src/metrics.test.ts; }

# Redaction is the property that makes `logger.error("failed", { error })` safe
# to write without inspecting what the object carries.
step_logs() { use_test_environment; pnpm --filter @musubi/config exec tsx src/logger.test.ts; }

# `--entrypoint`: the image runs the prometheus binary by default, which takes
# `promtool` as an argument it does not recognise.
promtool() {
  local target=$1 container=(--rm)
  shift
  [ -z "${CI_CONTAINER_ARGS:-}" ] || read -ra container <<< "$CI_CONTAINER_ARGS"
  docker run "${container[@]}" -v "${CI_HOST_WORKSPACE:-$PWD}/ops/prometheus:$target:ro" \
    --entrypoint /bin/promtool prom/prometheus:v3.7.3 "$@"
}

# A rule Prometheus refuses to load pages nobody.
step_alert_rules() { promtool /rules check rules /rules/musubi-alerts.yml; }
step_prometheus_config() { promtool /etc/prometheus check config /etc/prometheus/prometheus.yml; }

# --- Typecheck, test, lint, docs, and migrations -----------------------------

step_texts() { pnpm i18n:check; }
step_check() { use_test_environment; pnpm check; }

step_migrations_committed() {
  use_test_environment
  pnpm db:generate
  local changes
  changes=$(git status --porcelain -- packages/db/drizzle)
  if [ -n "$changes" ]; then
    echo "$changes"
    echo "::error::Schema and committed Drizzle migrations differ"
    return 1
  fi
}

# --- Database integration ----------------------------------------------------

# Applying every committed migration to an empty database is the only place the
# whole chain runs forward from nothing.
step_db_migrate() { use_database_environment; pnpm db:migrate; }

step_shard_planner() { node --test scripts/ci-shards.test.mjs; }

# Suites stay sequential within a shard, which owns its PostgreSQL.
step_db_shard() {
  use_database_environment
  CI_SHARD_OUTPUT_DIR="$RUNNER_TEMP/ci-db" node scripts/ci-shards.mjs db "$1"
}

# A frozen standalone production closure and its installed reference/process
# corpus, against the same disposable PostgreSQL.
step_conformance() {
  use_database_environment
  export REFERENCE_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres
  export REFERENCE_CREDENTIAL_KEY=6666666666666666666666666666666666666666666666666666666666666666
  local candidate_dir="$RUNNER_TEMP/sync-alpha"
  local verify="$candidate_dir/candidate/scripts/verify-sync-alpha.mjs"
  node scripts/package-sync-alpha.mjs --ref "$GITHUB_SHA" --output "$candidate_dir"
  node "$verify" --candidate "$candidate_dir/candidate" --mode deterministic --report "$RUNNER_TEMP/sync-alpha-deterministic.json"
  node "$verify" --candidate "$candidate_dir/candidate" --mode reference-db --report "$RUNNER_TEMP/sync-alpha-reference-db.json"
  node scripts/sync-conformance.mjs --mode host-compat --json --report "$RUNNER_TEMP/sync-alpha-host-compat.json"
  pnpm test:sync-alpha:cleanup-db
}

# --- Browser checks ----------------------------------------------------------

# GitHub runners only; scripts/ci/Dockerfile installs the same packages.
# Runner-provided Chrome feeds can have inconsistent indexes and are not OS
# dependency sources. Signed Ubuntu packages stay, the stalling Azure route
# goes, and acquisition retries are bounded.
step_browser_system() {
  sudo rm -f /etc/apt/sources.list.d/google-chrome*.list /etc/apt/sources.list.d/google-chrome*.sources
  sudo "$(command -v node)" scripts/prepare-playwright-apt.mjs
  pnpm --filter @musubi/web exec playwright install-deps chromium
}

# The Storybook runner exits 0 when it cannot launch a browser, so a launch
# that works is what makes that job mean anything.
step_browser() {
  pnpm --filter @musubi/web exec playwright install chromium
  pnpm --filter @musubi/web exec node -e '
    require("@playwright/test").chromium.launch().then(async browser => {
      console.log(`Chromium ${browser.version()} launches`);
      await browser.close();
    }).catch(error => { console.error(error); process.exitCode = 1; })'
}

step_web_shard() { CI_SHARD_OUTPUT_DIR="$RUNNER_TEMP/ci-web" node scripts/ci-shards.mjs web "$1"; }

# Every story in a real browser, with its play function run and the a11y addon
# asserting against it: the only automatic check of keyboard behaviour, focus
# return, accessible names and contrast.
step_storybook() { pnpm storybook:web:test; }

# --- Client bundle secret scan -----------------------------------------------

# Builds the client with canaries in server-only variables and fails if any
# reaches a file the browser can fetch.
step_bundle_scan() { node scripts/scan-client-bundle.mjs; }

# --- Images and containers ---------------------------------------------------

# GitHub builds through docker/build-push-action, whose cache the release build
# reads. This is the same build against the local Docker layer cache.
step_image() {
  docker buildx build --platform linux/amd64 --file "$2" --load --tag "musubi-$1:$image_tag" .
}

# The images declare their own HEALTHCHECK, so wait on that rather than
# inventing a second definition of "ready" that could disagree with it.
wait_healthy() {
  local container=$1 attempts=$2 state
  for _ in $(seq 1 "$attempts"); do
    state=$(docker inspect -f '{{.State.Running}} {{.State.Health.Status}}' "$container") || state=gone
    case "$state" in
      "true healthy") return 0 ;;
      "true "*) sleep 2 ;;
      *) break ;;
    esac
  done
  echo "::error::$container never became healthy (running, health: $state)"
  docker logs "$container"
  return 1
}

logs_on_failure() {
  local container=$1 status=0
  shift
  "$@" || status=$?
  [ "$status" -eq 0 ] || docker logs "$container"
  return "$status"
}

# Port 4330 is where playwright.production.config.ts looks. A local job shares
# its network with the container instead of publishing a port on the machine.
step_web_start() {
  local network=(-p 127.0.0.1:4330:3000)
  [ -z "${CI_CONTAINER_ARGS:-}" ] || read -ra network <<< "$CI_CONTAINER_ARGS -e PORT=4330"
  docker run -d --name "$web_container" "${network[@]}" "musubi-web:$image_tag"
}

step_web_healthy() { wait_healthy "$web_container" 30; }

# HTTP health alone cannot detect a crash while browser chunks initialize. Mocks
# API responses; exercises real production JS, not the Vite dev server.
step_web_production() { logs_on_failure "$web_container" pnpm --filter @musubi/web test:e2e:production; }

# Building the image does not prove it starts: migrations run at boot, a
# singleton advisory lock is taken, and the metrics server binds a second port.
#
# ENVIRONMENT=prod on purpose: it is the mode real installs run, and the one
# that enforces the auth secret, which is generated here and dies with the job.
step_api_start() {
  local network=(--network host)
  [ -z "${CI_CONTAINER_ARGS:-}" ] || read -ra network <<< "$CI_CONTAINER_ARGS"
  docker run -d --name "$api_container" "${network[@]}" \
    -e DATABASE_URL="$database_url" \
    -e ENVIRONMENT=prod \
    -e BETTER_AUTH_URL=http://localhost:7531 \
    -e BETTER_AUTH_SECRET="$(openssl rand -hex 32)" \
    -e API_SERVER_PORT=7531 \
    "musubi-api:$image_tag"
}

step_api_healthy() { wait_healthy "$api_container" 60; }

# The document every client reads first. A phone decides whether it is too old
# from `minClientVersion`, a browser tab whether to offer a reload from
# `version`; a wrong answer locks people out or nags them forever.
serves_identity() {
  local body
  body=$(curl -fsS --max-time 10 http://localhost:7531/api/v1/server) || return
  echo "$body"
  jq -e '.version and .minClientVersion' <<< "$body" > /dev/null
}
step_api_identity() { logs_on_failure "$api_container" serves_identity; }

# Its own port and HTTP server, so a scrape target that silently never came up
# is a real failure mode.
serves_metrics() {
  local body
  body=$(curl -fsS --max-time 10 http://localhost:9464/metrics) || return
  grep '^musubi_http_requests_total' <<< "$body"
}
step_api_metrics() { logs_on_failure "$api_container" serves_metrics; }

# --- Tasks through a real CalDAV server ---------------------------------------
# The only check where a task edited in the browser goes through the API and
# PostgreSQL to a CalDAV server and is read back from there. Radicale proves
# nothing about iCloud.

# The account is the one task-radicale.spec.ts signs in with.
step_radicale_start() {
  local network=(-p 127.0.0.1:5232:5232)
  [ -z "${CI_CONTAINER_ARGS:-}" ] || read -ra network <<< "$CI_CONTAINER_ARGS"
  docker run -d --name "$radicale_container" "${network[@]}" \
    --health-cmd 'wget -q -O /dev/null http://127.0.0.1:5232/.web/' --health-interval 1s \
    --entrypoint sh ghcr.io/kozea/radicale:3.8.0@sha256:0d60d544710bda0fa83bfdea685db731b6cbf74e12d7f22b4997e9cff3a50468 \
    -c 'echo musubi:musubi-radicale-test > /tmp/users && exec /app/bin/python /app/bin/radicale --hosts 0.0.0.0:5232 \
      --auth-type htpasswd --auth-htpasswd-filename /tmp/users --auth-htpasswd-encryption plain'
}

step_radicale_healthy() { wait_healthy "$radicale_container" 30; }

# Runs the API from source on an empty database, which it migrates at boot.
# `pnpm test:e2e:radicale` brings its own DATABASE_URL.
step_radicale_round_trip() {
  export DATABASE_URL="${DATABASE_URL:-$database_url}" ENVIRONMENT=dev BETTER_AUTH_URL=http://127.0.0.1:7531
  export BETTER_AUTH_SECRET=task-e2e-secret-with-at-least-32-characters
  export CALDAV_ENC_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  export FEDERATION_ALLOW_PRIVATE_HOSTS=true EXTERNAL_SYNC_INTERVAL_MIN=0 REQUIRE_EMAIL_VERIFICATION=false
  local health=http://127.0.0.1:7531/api/v1/server/ok
  if curl -s --max-time 5 -o /dev/null "$health"; then
    echo "::error::Port 7531 already answers; refusing to test against an unknown API and database"
    return 1
  fi
  api_log=$(mktemp)
  # One process, so that stopping it leaves nothing on the port.
  (cd apps/api && exec node --import tsx src/index.ts) > "$api_log" 2>&1 &
  api_pid=$!
  trap 'status=$?; kill "$api_pid" 2> /dev/null || true; wait "$api_pid" || true; [ "$status" -eq 0 ] || cat "$api_log"; rm -f "$api_log"' EXIT
  for _ in $(seq 1 60); do
    ! curl -fs --max-time 5 -o /dev/null "$health" || break
    kill -0 "$api_pid"
    sleep 1
  done
  curl -fsS --max-time 5 -o /dev/null "$health"
  RADICALE_E2E=true pnpm --filter @musubi/web exec playwright test e2e/task-radicale.spec.ts --workers=1 --retries=0
}

# --- iOS widgets -------------------------------------------------------------

step_apple_toolchain() { xcodebuild -version; swift --version; }

step_ios_storage() {
  local widget=apps/client/modules/musubi-agenda-widget/ios
  swiftc "$widget/WidgetSnapshot.swift" "$widget/WidgetStore.swift" \
    apps/client/widgets/tests/main.swift -o "$RUNNER_TEMP/widget-tests"
  "$RUNNER_TEMP/widget-tests"
}

step_ios_prebuild() {
  cd apps/client
  EXPO_NO_DOTENV=1 pnpm exec expo prebuild --platform ios --no-install
}

step_ios_plugin() { node apps/client/widgets/tests/plugin.test.cjs; }

step_ios_extension() {
  cd apps/client
  EXPO_NO_DOTENV=1 xcodebuild -project ios/Musubi.xcodeproj -target MusubiWidgets \
    -configuration Release -sdk iphonesimulator CODE_SIGNING_ALLOWED=NO build
}

step_ios_pods() { cd apps/client/ios; EXPO_NO_DOTENV=1 pod install; }

step_ios_app() {
  cd apps/client
  EXPO_NO_DOTENV=1 xcodebuild -workspace ios/Musubi.xcworkspace -scheme Musubi \
    -configuration Debug -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
    CODE_SIGNING_ALLOWED=NO build
}

run_step() {
  local function="step_${1//-/_}"
  if [ -z "${1:-}" ] || ! declare -F "$function" > /dev/null; then
    echo "Unknown step: ${1:-(none)}" >&2
    return 64
  fi
  shift
  cd "${GITHUB_WORKSPACE:-$here/..}"
  "$function" "$@"
}
