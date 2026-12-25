import { handleStopSignal } from "./shutdown";

/** From here on this process is a server that stops. Nothing undoes it, so this comes last in a test. */
export function stopHere() {
  const { exit } = process;
  process.exit = (() => undefined) as unknown as typeof process.exit;
  try { handleStopSignal("SIGTERM"); } finally { process.exit = exit; }
}
