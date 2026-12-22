// The Docker executor: every job gets its own copy of the checkout, its own
// network and, when it needs one, its own PostgreSQL, the way every GitHub job
// had its own machine.
//
// Guarantees: every container and image of a run carries the run's id, so
// close(), cleanUp() and a later run's sweep() remove exactly those. No port
// is published on the host.
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { cp, mkdir, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { exec, firstLine } from "./host.mjs";
import { ownShare } from "./schedule.mjs";

const REPO_LABEL = "musubi-ci.repo=musubi";
const RUN_LABEL = "musubi-ci.run";
const CLEAN_UP_MS = 5 * 60_000;
const DOCKER_SOCKET = "/var/run/docker.sock";
const SMOKE_IMAGE = /^musubi-(?:api|web|docs):smoke-(\d+-\d+)$/;
const lines = text => text.split("\n").filter(Boolean);
const docker = (args, options) => exec("docker", args, options);

// Copies share their blocks with the original where the file system can.
export const copyTree = (from, to, signal) => exec("cp", ["-a", "--reflink=auto", from, to], { signal });

// Tests leave read-only directories behind, which rm refuses to empty.
export async function removeTree(path, signal) {
  const removed = await exec("rm", ["-rf", path], { signal, check: false });
  if (removed.code === 0) return;
  await exec("chmod", ["-R", "u+rwX", path], { signal });
  await exec("rm", ["-rf", path], { signal });
}

async function removeRun(runId) {
  const signal = AbortSignal.timeout(CLEAN_UP_MS);
  const containers = lines((await docker(["ps", "-aq", "--filter", `label=${RUN_LABEL}=${runId}`], { signal })).stdout);
  if (containers.length) await docker(["rm", "--force", "--volumes", ...containers], { signal });
  const images = lines((await docker(["images", "--format", "{{.Repository}}:{{.Tag}}"], { signal })).stdout);
  const own = images.filter(image => SMOKE_IMAGE.exec(image)?.[1] === runId);
  if (own.length) await docker(["image", "rm", ...own], { signal });
}

// Removes what runs that were killed outright left in Docker.
export async function sweepDocker(isAlive) {
  const labels = (await docker(["ps", "-a", "--filter", `label=${REPO_LABEL}`, "--format", `{{.Label "${RUN_LABEL}"}}`])).stdout;
  const images = (await docker(["images", "--format", "{{.Repository}}:{{.Tag}}"])).stdout;
  const runs = new Set([...lines(labels), ...lines(images).map(image => SMOKE_IMAGE.exec(image)?.[1]).filter(Boolean)]);
  for (const runId of runs) if (!isAlive(runId)) await removeRun(runId);
}

// The tool image is named after everything that goes into it.
async function toolImage(checkout, { log, signal }) {
  const directory = join(checkout, "scripts/ci");
  const manifest = JSON.parse(await readFile(join(checkout, "package.json"), "utf8"));
  const web = JSON.parse(await readFile(join(checkout, "apps/web/package.json"), "utf8"));
  const versions = {
    NODE_VERSION: (await readFile(join(checkout, ".nvmrc"), "utf8")).trim(),
    PNPM_VERSION: /^pnpm@(\d+\.\d+\.\d+)/.exec(manifest.packageManager)?.[1],
    PLAYWRIGHT_VERSION: web.devDependencies["@playwright/test"],
  };
  for (const [name, version] of Object.entries(versions)) {
    if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error(`${name} is not pinned to an exact version: ${version}`);
  }
  const dockerfile = await readFile(join(directory, "Dockerfile"));
  const image = `musubi-ci-tools:${createHash("sha256").update(dockerfile).update(JSON.stringify(versions)).digest("hex").slice(0, 16)}`;
  if ((await docker(["image", "inspect", image], { signal, check: false })).code !== 0) {
    const args = Object.entries(versions).flatMap(([name, version]) => ["--build-arg", `${name}=${version}`]);
    await docker(["buildx", "build", "--load", "--tag", image, ...args, "--file", join(directory, "Dockerfile"), directory], { log, signal });
  }
  return image;
}

const VERSIONS = `
echo "os=$(. /etc/os-release && echo "$PRETTY_NAME")"
echo "node=$(node --version)"
echo "pnpm=$(pnpm --version)"
echo "java=$("$JAVA_HOME_17_X64/bin/java" --version | head -n 1)"
echo "python=$(python3 --version)"
echo "openssl=$(openssl version)"
echo "buildx=$(docker buildx version)"
`;

export async function createDockerExecutor({ checkout, runId, runDir, cacheDir, sha, postgresImage, logDir, signal, androidHome }) {
  const image = await toolImage(checkout, { log: join(logDir, "tool-image.log"), signal });
  const user = `${process.getuid()}:${process.getgid()}`;
  for (const name of ["pnpm-store", "playwright", "gradle"]) await mkdir(join(cacheDir, name), { recursive: true });
  // One copy at a time: parallel copies of 270 000 files only slow each other.
  let trees = Promise.resolve();
  const inTurn = work => { const next = trees.then(work); trees = next.catch(() => {}); return next; };

  const environment = {
    CI: "true", AGENT_TEST_WINDOW: "1", HOME: "/work/home", RUNNER_TEMP: "/work/temp",
    GITHUB_WORKSPACE: "/work/checkout", GITHUB_SHA: sha, CI_RUN_ID: runId,
    pnpm_config_store_dir: "/cache/pnpm-store", PLAYWRIGHT_BROWSERS_PATH: "/cache/playwright", GRADLE_USER_HOME: "/cache/gradle",
  };
  const labels = ["--label", REPO_LABEL, "--label", `${RUN_LABEL}=${runId}`];
  const limits = ({ cpus, memoryGb }) => ["--cpus", String(cpus), "--memory", `${memoryGb}g`, "--memory-swap", `${memoryGb}g`, "--cpu-shares", "512"];

  async function startPostgres(job, name, own, limit) {
    const since = String(Date.now() / 1000);
    await docker(["run", "--detach", "--name", name, ...labels, ...own, ...limits(job.postgres), "--tmpfs", "/var/lib/postgresql/data",
      "-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_PASSWORD=postgres", "-e", "POSTGRES_DB=musubi",
      // Over TCP: the server that initialises the database listens on the socket only.
      "--health-cmd", "pg_isready -h 127.0.0.1 -U postgres -d musubi", "--health-interval", "1s", "--health-timeout", "5s", "--health-retries", "60",
      postgresImage], { signal: limit });
    const event = await firstLine("docker", ["events", "--since", since, "--filter", `container=${name}`,
      "--filter", "event=health_status", "--filter", "event=die", "--format", "{{.Action}}"], limit);
    if (event !== "health_status: healthy") {
      throw new Error(`PostgreSQL did not become healthy (${event}): ${(await docker(["logs", name])).stderr.slice(-2000)}`);
    }
  }

  async function openJob(job, tree, limit) {
    const directory = join(runDir, "jobs", job.id);
    const name = `musubi-ci-${runId}-${job.id}`, database = `${name}-postgres`;
    const own = ["--label", `musubi-ci.job=${job.id}`];
    const logs = join(logDir, job.id);
    let order = 0;
    const close = async ({ failed, signal: closing }) => {
      const containers = lines((await docker(["ps", "-aq", "--filter", `label=${RUN_LABEL}=${runId}`, "--filter", `label=musubi-ci.job=${job.id}`], { signal: closing })).stdout);
      if (containers.length) await docker(["rm", "--force", "--volumes", ...containers], { signal: closing });
      for (const path of [...(job.evidence ?? []), ...(failed ? job.failureEvidence ?? [] : [])]) {
        if (!existsSync(join(directory, path))) continue;
        await mkdir(dirname(join(logs, "evidence", path)), { recursive: true });
        await cp(join(directory, path), join(logs, "evidence", path), { recursive: true });
      }
      await inTurn(() => removeTree(directory, closing));
    };
    try {
      await mkdir(logs, { recursive: true });
      for (const part of ["home", "temp"]) await mkdir(join(directory, part), { recursive: true });
      await inTurn(() => copyTree(tree, join(directory, "checkout"), limit));
      if (job.postgres) await startPostgres(job, database, own, limit);
      const args = ["run", "--detach", "--init", "--name", name, ...labels, ...own, ...limits(ownShare(job)), "--user", user, "--shm-size", "1g",
        ...(job.postgres ? ["--network", `container:${database}`] : []),
        "--volume", `${directory}:/work`, "--volume", `${cacheDir}:/cache`, "--workdir", "/work/checkout"];
      const variables = { ...environment };
      if (job.docker) {
        args.push("--volume", `${DOCKER_SOCKET}:${DOCKER_SOCKET}`, "--group-add", String(statSync(DOCKER_SOCKET).gid));
        variables.CI_HOST_WORKSPACE = join(directory, "checkout");
      }
      if (job.service) {
        variables.CI_CONTAINER_ARGS = [...labels, ...own, ...limits(job.service), "--network", `container:${job.postgres ? database : name}`].join(" ");
      }
      if (job.android) {
        if (!existsSync(join(androidHome, "platforms"))) throw new Error(`no Android SDK in ${androidHome}`);
        args.push("--volume", `${androidHome}:/opt/android-sdk:ro`);
        variables.ANDROID_HOME = "/opt/android-sdk";
      }
      args.push(...Object.entries(variables).flatMap(([key, value]) => ["-e", `${key}=${value}`]), image, "sleep", "infinity");
      await docker(args, { signal: limit });
    } catch (error) {
      await close({ failed: true, signal: AbortSignal.timeout(CLEAN_UP_MS) });
      throw error;
    }
    return {
      close,
      async step(step, stepLimit) {
        const log = join(logs, `${String(++order).padStart(2, "0")}-${step.id}.log`);
        try {
          const { code } = await docker(["exec", name, "scripts/ci.sh", "step", step.id, ...step.args], { log, signal: stepLimit, check: false });
          return { code, log };
        } catch (cause) {
          // A step that was stopped still says how far it got.
          throw Object.assign(new Error(cause.message, { cause }), { log });
        }
      },
    };
  }

  // The one installed checkout that the jobs' copies are made from.
  async function install(job, tree, limit) {
    const session = await openJob(job, tree, limit);
    return {
      step: session.step,
      close: async state => {
        if (!state.failed) await exec("mv", [join(runDir, "jobs", job.id, "checkout"), join(runDir, "installed")]);
        await session.close(state);
      },
    };
  }

  async function versions() {
    const inside = lines((await docker(["run", "--rm", ...labels, image, "bash", "-c", VERSIONS], { signal })).stdout).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]);
    const sdk = async part => (existsSync(join(androidHome, part)) ? (await readdir(join(androidHome, part))).sort().join(", ") : "missing");
    return {
      ...Object.fromEntries(inside),
      toolImage: image,
      docker: (await docker(["version", "--format", "{{.Server.Version}}"], { signal })).stdout.trim(),
      postgres: postgresImage,
      androidBuildTools: await sdk("build-tools"), androidNdk: await sdk("ndk"), androidCmake: await sdk("cmake"),
    };
  }

  return {
    versions,
    open: (job, limit) => job.install
      ? install(job, checkout, limit)
      : openJob(job, job.dependencies === false ? checkout : join(runDir, "installed"), limit),
    cleanUp: () => removeRun(runId),
  };
}

export const defaultAndroidHome = () => process.env.ANDROID_HOME ?? join(homedir(), "Android/Sdk");
