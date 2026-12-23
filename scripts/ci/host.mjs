// Processes on the host. None of them outlives the runner, however that ends.
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";

// Runs a command to its end. With `log` its output goes to that file, otherwise
// it is returned. Rejects when the command cannot start or the signal aborts;
// a non-zero exit rejects unless `check` is false. The kernel kills the command
// when this process dies.
export async function exec(command, args, { signal, log, check = true, ...options } = {}) {
  signal?.throwIfAborted();
  const file = log ? openSync(log, "a") : null;
  const output = [], errors = [];
  let child;
  try {
    child = spawn("setpriv", ["--pdeathsig", "KILL", command, ...args], { stdio: ["ignore", file ?? "pipe", file ?? "pipe"], ...options });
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

// What a held command runs last: it says that it is ready, then waits for the
// end of a pipe that only the runner keeps open.
export const HOLD = "echo started; exec cat";

// Starts a command that ends with HOLD and resolves once it is ready. It ends
// on release() or when this process dies, however that happens. It has its own
// process group, so Ctrl-C reaches it through release(), after the clean-up.
export async function hold(command, args, signal) {
  signal.throwIfAborted();
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
  const closed = once(child, "close");
  closed.catch(() => {});
  // It may have ended by itself before release() closes the pipe.
  child.stdin.on("error", () => {});
  const said = [];
  child.stderr.on("data", chunk => said.push(chunk));
  const stop = () => { if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL"); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    let ready = false;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line === "started") { ready = true; break; }
      said.push(`${line}\n`);
    }
    if (!ready) await closed;
    signal.throwIfAborted();
    if (!ready) throw new Error(`${command} ended before it was ready: ${said.join("").trim().slice(-2000)}`);
  } finally {
    signal.removeEventListener("abort", stop);
  }
  child.stdout.resume();
  return async limit => {
    limit?.addEventListener("abort", stop, { once: true });
    child.stdin.end();
    try {
      await closed;
    } finally {
      limit?.removeEventListener("abort", stop);
    }
  };
}
