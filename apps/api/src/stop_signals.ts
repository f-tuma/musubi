// The first import of index.ts, so that a stop during the rest of the start is
// handled too. It loads no package. Until then the signal has to end the process:
// Compose sets `init`, because a container's first process would ignore it.
import { handleStopSignal } from "./shutdown";

process.on("SIGTERM", handleStopSignal);
process.on("SIGINT", handleStopSignal);
