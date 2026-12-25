import type { NextFunction, Request, Response } from "express";
import type { Server } from "node:http";
import type { StructuredLogger } from "@musubi/config/logger";

/**
 * The longest a stopped server works on. Compose gives it `stop_grace_period`,
 * which has to be longer: after that the process is killed wherever it is.
 */
export const SHUTDOWN_LIMIT_MS = 20_000;
/** What a refused client waits before it repeats the request; the next server starts meanwhile. */
const RETRY_AFTER_SECONDS = 5;

const stopping = new AbortController();
let stop: ((signal: NodeJS.Signals) => void) | undefined;
let onIdle: (() => void) | undefined;
/** Requests, their handlers and scheduled runs that have begun and not ended. */
const running = new Set<Response | Promise<unknown>>();

/** Aborts at the signal. For a long run that can end early and go on in the next one. */
export const stopSignal = stopping.signal;
export const isStopping = () => stopSignal.aborted;

function ended(work: Response | Promise<unknown>) {
  running.delete(work);
  if (running.size === 0) onIdle?.();
}

/** A stopped server waits for this work, up to the limit. */
export function finishBeforeExit<T>(work: Promise<T>): Promise<T> {
  running.add(work);
  const done = () => ended(work);
  work.then(done, done);
  return work;
}

/** For a response that does not end by itself. Whoever opened it ends it. */
export function exitWithoutWaitingFor(res: Response) { ended(res); }

export function refuseBecauseStopping(res: Response) {
  res.set({ Connection: "close", "Retry-After": String(RETRY_AFTER_SECONDS) });
  res.status(503).json({ error: "The server is restarting. Try again in a moment." });
}

/**
 * Counts the requests to wait for. After the signal a new connection is refused
 * by the system; only a request on a connection that is still open gets here and
 * is told to come back.
 */
export function middlewareShutdown(_req: Request, res: Response, next: NextFunction) {
  if (isStopping()) return refuseBecauseStopping(res);
  running.add(res);
  res.once("close", () => ended(res));
  next();
}

/** The first signal stops the server; more of them neither hurry nor delay it. */
export function handleStopSignal(signal: NodeJS.Signals) {
  if (isStopping()) return;
  stopping.abort();
  if (stop) stop(signal);
  // Nothing has been taken on yet. The code is the one of a process the signal ended.
  else process.exit(signal === "SIGINT" ? 130 : 143);
}

/**
 * From here on a signal lets what has begun finish. `finishWork` stops taking on
 * new work when it is first called and resolves when none is left; it is asked
 * again after the requests that could have added some. `release` comes last,
 * because it lets the next server start.
 */
export function finishWorkOnStop({ server, logger, endStreams, finishWork, release }: {
  server: Server;
  logger: StructuredLogger;
  endStreams: () => void;
  finishWork: () => Promise<void>;
  release: () => Promise<void>;
}) {
  stop = (signal) => {
    const startedAt = performance.now();
    const durationMs = () => Math.round(performance.now() - startedAt);
    setTimeout(() => {
      logger.warn("server.stop_incomplete", { durationMs: durationMs(), requestsAndRuns: running.size });
      process.exit(1);
    }, SHUTDOWN_LIMIT_MS);
    const finish = async () => {
      server.close();
      for (const work of running) if (!(work instanceof Promise) && !work.headersSent) work.setHeader("Connection", "close");
      endStreams();
      logger.info("server.stopping", { signal, requestsAndRuns: running.size });
      // Now, so that requests stop waiting for new work. A failure repeats below.
      finishWork().catch(() => undefined);
      do {
        if (running.size > 0) await new Promise<void>((resolve) => { onIdle = resolve; });
        await finishWork();
      } while (running.size > 0);
      await release();
      logger.info("server.stopped", { durationMs: durationMs() });
      process.exit(0);
    };
    finish().catch((error: unknown) => {
      logger.error("server.stop_failed", { durationMs: durationMs(), error });
      process.exit(1);
    });
  };
}
