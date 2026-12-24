// The first import of index.ts: the server is the container's first process, and
// that one ignores a signal it has no handler for. It loads no package.
import { handleStopSignal } from "./shutdown";

process.on("SIGTERM", handleStopSignal);
process.on("SIGINT", handleStopSignal);
