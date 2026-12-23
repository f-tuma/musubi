// The Docker executor: every job gets its own copy of the checkout, its own
// network and, when it needs one, its own PostgreSQL, the way every GitHub job
// had its own machine.
//
// Guarantees: no container outlives the runner, however that ends. A job's
// container and its PostgreSQL stop when the pipe from the runner closes, and
// what a step starts shares the job container's process namespace, which the
// kernel empties with it. All carry the run's label, so removeRun() finds what
// is left. No port is published on the host.
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { cp, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { HOLD, exec, hold } from "./host.mjs";
import { retriedTests } from "./result.mjs";
import { timeLimit } from "./schedule.mjs";

const LABEL = "musubi-ci.mode", JOB_LABEL = "musubi-ci.job", TOOLS_LABEL = "musubi-ci.tools";
const DOCKER_SOCKET = "/var/run/docker.sock";
const CLEAN_UP_MINUTES = 5;
const lines = text => text.split("\n").filter(Boolean);
const docker = (args, options) => exec("docker", args, options);

// Caps of a job's own container, and of its PostgreSQL and each container its
// steps start. All of them run on the CPUs of their job. CPU quotas and shares
// are not used: a sched_ext scheduler, such as scx_lavd, ignores both.
// Image builds run in the Docker daemon, outside any cap.
const limits = (cpus, memory) => ["--cpuset-cpus", cpus, "--memory", memory, "--memory-swap", memory];
const jobLimits = cpus => limits(cpus, "10g"), helperLimits = cpus => limits(cpus, "2g");

// Every other CPU of the machine, dealt out to the jobs that run at once. The
// containers of a run, and of a `--fast` one next to it, so leave half of the
// machine alone, half of each kind of core where the kinds are numbered in turn.
export function cpuSets(online, jobs) {
  const cpus = online.trim().split(",").flatMap(range => {
    const [first, last = first] = range.split("-").map(Number);
    return Array.from({ length: last - first + 1 }, (_, index) => first + index);
  });
  const half = cpus.filter((_, index) => index % 2 === 0).slice(0, Math.floor(cpus.length / 2));
  // Docker reads an empty set as every CPU.
  if (!(half.length >= jobs)) throw new Error(`Half of the CPUs "${online.trim()}" are too few for ${jobs} jobs at once`);
  return Array.from({ length: jobs }, (_, job) => half.filter((_, index) => index % jobs === job).join(","));
}

const POSTGRES = `docker-entrypoint.sh postgres >&2 & server=$!
# Over TCP: the server that initialises the database listens on the socket only.
until pg_isready -q -h 127.0.0.1 -U postgres -d musubi; do kill -0 $server || exit 1; sleep 1; done
${HOLD}`;

// Tests leave read-only directories behind, which rm refuses to empty.
export async function removeTree(path, signal) {
  const removed = await exec("rm", ["-rf", path], { signal, check: false });
  if (removed.code === 0) return;
  await exec("chmod", ["-R", "u+rwX", path], { signal });
  await exec("rm", ["-rf", path], { signal });
}

async function removeContainers(label, signal) {
  const found = lines((await docker(["ps", "-aq", "--filter", `label=${label}`], { signal })).stdout);
  if (found.length) await docker(["rm", "--force", "--volumes", ...found], { signal });
}

// Removes every container and image of the run of this mode, of which there is
// only one at a time.
export async function removeRun(mode) {
  const signal = timeLimit(CLEAN_UP_MINUTES);
  await removeContainers(`${LABEL}=${mode}`, signal);
  const images = lines((await docker(["images", "--filter", `reference=musubi-*:smoke-${mode}`, "--format", "{{.Repository}}:{{.Tag}}"], { signal })).stdout);
  if (images.length) await docker(["image", "rm", ...images], { signal });
}

// The tool image is named after everything that goes into it. Building a new
// one removes those that are unused and older than a week.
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
    await docker(["image", "prune", "--all", "--force", "--filter", `label=${TOOLS_LABEL}`, "--filter", "until=168h"], { signal });
  }
  return { image, versions };
}

export async function createDockerExecutor({ checkout, mode, runDir, cacheDir, sha, atOnce, postgresImage, logDir, signal }) {
  const free = cpuSets(await readFile("/sys/devices/system/cpu/online", "utf8"), atOnce);
  const { image, versions } = await toolImage(checkout, { log: join(logDir, "tool-image.log"), signal });
  const user = `${process.getuid()}:${process.getgid()}`;
  const androidHome = process.env.ANDROID_HOME ?? join(homedir(), "Android/Sdk");
  for (const name of ["pnpm-store", "playwright", "gradle"]) await mkdir(join(cacheDir, name), { recursive: true });

  const environment = {
    CI: "true", AGENT_TEST_WINDOW: "1", HOME: "/work/home", RUNNER_TEMP: "/work/temp",
    GITHUB_WORKSPACE: "/work/checkout", GITHUB_SHA: sha, CI_RUN_ID: mode,
    pnpm_config_store_dir: "/cache/pnpm-store", PLAYWRIGHT_BROWSERS_PATH: "/cache/playwright", GRADLE_USER_HOME: "/cache/gradle",
  };

  async function openJob(job, tree, limit) {
    const directory = join(runDir, "jobs", job.id), logs = join(logDir, job.id);
    const name = `musubi-ci-${mode}-${job.id}`, database = `${name}-postgres`;
    const own = `${JOB_LABEL}=${mode}-${job.id}`;
    const labels = ["--label", `${LABEL}=${mode}`, "--label", own];
    const cpus = free.shift();
    if (!cpus) throw new Error(`More than ${atOnce} jobs at once`);
    const held = [];
    const start = async (container, args) => held.push(await hold("docker", ["run", "--interactive", "--init", "--name", container, ...labels, ...args], limit));
    let order = 0;
    const close = async closing => {
      await removeContainers(own, closing);
      for (const release of held) await release(closing);
      free.push(cpus);
      for (const path of (job.evidence ?? []).filter(path => existsSync(join(directory, path)))) {
        await mkdir(dirname(join(logs, "evidence", path)), { recursive: true });
        await cp(join(directory, path), join(logs, "evidence", path), { recursive: true });
      }
      await removeTree(directory, closing);
    };
    try {
      for (const path of [logs, join(directory, "home"), join(directory, "temp")]) await mkdir(path, { recursive: true });
      // Copies share their blocks with the original where the file system can.
      await exec("cp", ["-a", "--reflink=auto", tree, join(directory, "checkout")], { signal: limit });
      if (job.postgres) {
        await start(database, [...helperLimits(cpus), "--tmpfs", "/var/lib/postgresql/data",
          "-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_PASSWORD=postgres", "-e", "POSTGRES_DB=musubi",
          "--entrypoint", "sh", postgresImage, "-c", POSTGRES]);
      }
      const network = `container:${job.postgres ? database : name}`;
      const args = [...jobLimits(cpus), "--user", user, "--shm-size", "1g", ...(job.postgres ? ["--network", network] : []),
        "--volume", `${directory}:/work`, "--volume", `${cacheDir}:/cache`, "--workdir", "/work/checkout"];
      const variables = { ...environment };
      if (job.docker) {
        args.push("--volume", `${DOCKER_SOCKET}:${DOCKER_SOCKET}`, "--group-add", String(statSync(DOCKER_SOCKET).gid));
        variables.CI_HOST_WORKSPACE = join(directory, "checkout");
        variables.CI_CONTAINER_ARGS = [...labels, ...helperLimits(cpus), "--network", network, "--pid", `container:${name}`].join(" ");
      }
      if (job.android) {
        if (!existsSync(join(androidHome, "platforms"))) throw new Error(`no Android SDK in ${androidHome}`);
        args.push("--volume", `${androidHome}:/opt/android-sdk:ro`);
        variables.ANDROID_HOME = "/opt/android-sdk";
      }
      args.push(...Object.entries(variables).flatMap(([key, value]) => ["-e", `${key}=${value}`]), image, "sh", "-c", HOLD);
      await start(name, args);
    } catch (error) {
      await close(timeLimit(CLEAN_UP_MINUTES));
      throw error;
    }
    return {
      close,
      async step(step, stepLimit) {
        const log = join(logs, `${String(++order).padStart(2, "0")}-${step.id}.log`);
        try {
          const { code } = await docker(["exec", name, "scripts/ci.sh", "step", step.id, ...step.args], { log, signal: stepLimit, check: false });
          const report = step.playwright && join(directory, step.playwright);
          // A failed step may have ended before its report; a passed one has it.
          const retried = report && (code === 0 || existsSync(report)) ? await retriedTests(report) : [];
          return { code, log, retried };
        } catch (cause) {
          // A step that was stopped still says how far it got.
          throw Object.assign(new Error(cause.message, { cause }), { log });
        }
      },
    };
  }

  // The one installed checkout that the jobs' copies are made from.
  async function install(job, limit) {
    const session = await openJob(job, checkout, limit);
    return {
      step: session.step,
      close: async closing => {
        await exec("mv", [join(runDir, "jobs", job.id, "checkout"), join(runDir, "installed")], { signal: closing });
        await session.close(closing);
      },
    };
  }

  return {
    versions: { ...versions, toolImage: image, postgres: postgresImage },
    open: (job, limit) => job.install ? install(job, limit) : openJob(job, job.dependencies === false ? checkout : join(runDir, "installed"), limit),
  };
}
