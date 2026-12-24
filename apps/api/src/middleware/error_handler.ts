import { DuplicateEventMutationError, DuplicateTaskMutationError, TaskSourceChangedError } from "@musubi/db";
import type { NextFunction, Request, Response } from "express";
import { logger } from "@musubi/config";
import { httpErrorFor } from "./http_error";
import { ProviderEventWriteError } from "../sync/event_write";
import { EventWritePending } from "../sync/event_write_pending";
import { CalendarReadAccessLost, ConnectedWithUnreadCalendars } from "../sync/read_access_lost";
import { EventWriteError, TaskDatesNeedUpdateError } from "@musubi/types";

export function middlewareErrorHandler(
  err: Error,
  req: Request,
  res: Response,
  _next: NextFunction,
) {
  // The connected account is added to the answer `err.answer` gives alone.
  const connected = err instanceof ConnectedWithUnreadCalendars ? err : undefined;
  if (connected) err = connected.answer;
  const { statusCode, errorMessage } =
    err instanceof DuplicateEventMutationError || err instanceof DuplicateTaskMutationError || err instanceof TaskSourceChangedError
      ? { statusCode: 409, errorMessage: err.message }
      : err instanceof ProviderEventWriteError
      ? {
          statusCode: 409,
          errorMessage:
            "Remote event version changed or is unavailable. No changes were saved. Refresh and reconcile before retrying.",
        }
      // A deferred or timed-out preflight before event admission is a known
      // temporary wait, not a permission answer or a failed event mutation.
      : err instanceof EventWritePending
      ? { statusCode: 503, errorMessage: err.message }
      : err instanceof CalendarReadAccessLost
      ? { statusCode: 400, errorMessage: err.notice }
      : httpErrorFor(err);
  const fields = {
    requestId: req.requestId,
    method: req.method,
    route: typeof req.route?.path === "string" ? req.route.path : "<unmatched>",
    status: statusCode,
    ...(req.user?.id ? { userId: req.user.id } : {}),
  };
  // The wait of one calendar account stays out of Retry-After, which asks a
  // client to hold every request to this server; the body's retryAt names it.
  if (err instanceof EventWritePending) {
    logger.warn("http.request.rejected", { ...fields, errorName: err.name, errorMessage: err.message, reason: err.reason, retryAtMs: err.retryAtMs });
  } else if (statusCode >= 500) {
    logger.error("http.request.failed", { ...fields, error: err });
  } else {
    logger.warn("http.request.rejected", {
      ...fields,
      errorName: err.name,
      errorMessage: err.message,
    });
  }

  res.status(statusCode).json({
    error: errorMessage,
    ...(err instanceof DuplicateEventMutationError
      ? { code: "event-mutation-duplicate", localCommitted: false } : {}),
    ...(err instanceof DuplicateTaskMutationError ? { code: "task-mutation-duplicate", localCommitted: false } : {}),
    ...(err instanceof TaskSourceChangedError ? { code: "task-source-changed", localCommitted: false } : {}),
    ...(err instanceof TaskDatesNeedUpdateError ? { code: err.code, localCommitted: false } : {}),
    ...(err instanceof ProviderEventWriteError
      ? { code: err.code, localCommitted: false }
      : {}),
    ...(err instanceof EventWritePending
      ? { code: err.code, localCommitted: false, retryAt: new Date(err.retryAtMs).toISOString() }
      : {}),
    ...(err instanceof EventWriteError
      ? { reason: err.reason, capability: err.capability }
      : {}),
    ...(connected ? { connectedAccount: connected.connectedAccount } : {}),
    requestId: req.requestId,
  });
}
