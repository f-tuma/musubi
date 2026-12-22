// Processes, the turn on this machine and run identities on the host.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";

// Runs a command to its end. With `log` its output goes to that file, otherwise
// it is returned. Rejects when the command cannot start or the signal aborts;
// a non-zero exit rejects unless `check` is false.
export async function exec(command, args, { signal, log, check = true, ...options } = {}) {
  signal?.throwIfAborted();
  const file = log ? openSync(log, "a") : null;
  const output = [], errors = [];
  let child;
  try {
    child = spawn(command, args, { stdio: ["ignore", file ?? "pipe", file ?? "pipe"], ...options });
  } finally {
    if (file !== null) closeSync(file);
  }
  child.stdout?.on("data", chunk => output.push(chunk));
  child.stderr?.on("data", chunk => errors.push(chunk));
  const stop = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const [code, killedBy] = await once(child, "close");
    signal?.throwIfAborted();
    const stderr = Buffer.concat(errors).toString();
    const status = code ?? `signal ${killedBy}`;
    if (check && code !== 0) throw new Error(`${command} ${args[0] ?? ""} failed (${status})${log ? `, see ${log}` : `: ${stderr.trim()}`}`);
    return { code: status, stdout: Buffer.concat(output).toString(), stderr };
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

// The first line a command prints; the command is stopped once it is there.
export async function firstLine(command, args, signal) {
  signal.throwIfAborted();
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "close");
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  try {
    for await (const line of createInterface({ input: child.stdout })) return line;
    signal.throwIfAborted();
    throw new Error(`${command} ${args[0]} ended without a line`);
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    await closed;
  }
}

// A process is its pid and start time, so a recycled pid is never mistaken for
// a run that is still going.
function startTicks(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}
export const ownRunId = () => `${process.pid}-${startTicks(process.pid)}`;
export function isRunAlive(runId) {
  const match = /^(\d+)-(\d+)$/.exec(runId);
  return Boolean(match) && startTicks(match[1]) === match[2];
}

// Fails unless `heavy`, which keeps heavy runs on this machine from piling up,
// is installed: without it a full run would start unprotected.
export async function requireHeavy(heavy) {
  try {
    await exec(heavy, ["--status"]);
  } catch (error) {
    throw error.code === "ENOENT" ? new Error(`${heavy} is not installed, and a full run must not start without it`) : error;
  }
}

// Holds a normal `heavy` turn until release() or until this process dies: the
// holder waits for the end of a pipe that only this process keeps open. Inside
// `heavy scripts/ci.sh` the turn is already held, and heavy lets this through.
// The holder is in its own process group, so Ctrl-C reaches it through
// release(), after the clean-up.
export async function takeTurn(heavy, signal) {
  signal.throwIfAborted();
  const holder = spawn(heavy, ["sh", "-c", "echo started; exec cat"], { stdio: ["pipe", "pipe", "inherit"], detached: true });
  const closed = once(holder, "close");
  closed.catch(() => {});
  const stop = () => holder.kill("SIGTERM");
  signal.addEventListener("abort", stop, { once: true });
  try {
    const started = await Promise.race([once(holder.stdout, "data").then(() => true), closed.then(() => false)]);
    signal.throwIfAborted();
    if (!started) throw new Error(`${heavy} ended without giving this run its turn`);
  } finally {
    signal.removeEventListener("abort", stop);
  }
  return async () => { holder.stdin.end(); await closed; };
}
