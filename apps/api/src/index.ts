import "./stop_signals";
// Before every other import that loads a module: see instrument.ts.
import "./instrument";
import { createServer } from "node:http";
import { flush as flushTelemetry } from "@sentry/node";
import { drainOutlookMoves } from "./sync/outlook_moves";
import { handlerOutlookMoveOptions, handlerLatestOutlookMove, handlerPreviewOutlookMove, handlerReadOutlookMove, handlerStartOutlookMove } from "./handlers/outlook_moves";
import { handlerAvailabilitySources, handlerAvailabilitySelection, handlerAvailability } from "./handlers/availability";
import { assertEventTimeActivation } from "./event_time_activation";
import { config, logger } from "@musubi/config";
import { auth } from "@musubi/auth";
import { canSendEmail, emailsSettled, initializeEmailCapability } from "@musubi/emails";
import {
  deleteExpiredInvites,
  deleteExpiredMemberTokens,
  deleteExpiredSessions,
  deleteExpiredProviderCooldowns,
  purgeDeletedEvents,
  purgeEventMutations,
} from "@musubi/db";
import { migrateDatabase } from "@musubi/db/migrate";
import { runMemberConversions } from "./member_conversions";
import { toNodeHandler } from "better-auth/node";
import express from "express";
import { createJsonBodyParser } from "./middleware/json_body";
import cors from "cors";
import { middlewareErrorHandler } from "./middleware/error_handler";
import {
  handlerCreateCalendar,
  handlerGetCalendars,
  handlerGetCalendar,
  handlerRemoveCalendar,
  handlerUpdateCalendar,
  handlerJoinCalendar,
  handlerLeaveCalendar,
  handlerExportCalendar,
  handlerImportCalendar,
  handlerGetCalendarFromToken,
  handlerGetCalendarMembers,
  handlerSetMemberRole,
  handlerKickMember,
} from "./handlers/calendars";
import {
  handlerConfirmDeleteUser,
  handlerDeleteUser,
  handlerGetAvatar,
  handlerUploadAvatar,
} from "./handlers/users";
import {
  handlerCreateEvent,
  handlerCreateEventTime,
  handlerForkEvent,
  handlerGetAttendees,
  handlerGetEvents,
  handlerLinkEvent,
  handlerRemoveEvent,
  handlerSetAttendance,
  handlerUpdateEvent,
  handlerEditEventTime,
  handlerEventScope,
  handlerGetProviderEventState,
  handlerProviderReminderEdit,
  handlerProviderRsvpEdit,
  handlerProviderOrganizer, handlerOrganizerCalendar,
} from "./handlers/events";
import { handlerDiscardEventAlarm, handlerGetEventDeliveryInbox, handlerGetEventDelivery, handlerRetryEventDelivery, handlerGetEventDeliveryConflict, handlerResolveEventDelivery } from "./handlers/event_delivery";
import { registerTaskRoutes } from "./task_routes";
import { drainTaskOutbox } from "./sync/engine";
import { requireAuth } from "./middleware/require_auth";
import { BadRequestError, ForbiddenError } from "@musubi/types";
import { rateLimit } from "./middleware/rate_limit";
import {
  handlerCreateCalendarInvite,
  handlerGetCalendarInvites,
  handlerRevokeInvite,
  handlerSendCalendarInvite,
} from "./handlers/invites";
import { endStreams, handlerStream } from "./handlers/stream";
import {
  handlerListPushSubscriptions,
  handlerSubscribePush,
  handlerUnsubscribePush,
} from "./handlers/push";
import {
  handlerDeleteEventReminder,
  handlerGetReminders,
  handlerPutCalendarReminder,
  handlerPutEventReminder,
} from "./handlers/reminders";
import { middlewareLogHandler } from "./middleware/log_handler";
import {
  handlerGetSettings,
  handlerGetSettingsDocument,
  handlerPatchSettings,
  handlerSaveSettings,
} from "./handlers/settings";
import { handlerGetAnnouncements } from "./handlers/announcements";
import {
  handlerAppleAppSiteAssociation,
  handlerServer,
  handlerServerStatus,
} from "./handlers/server";
import { createAndroidAssetLinksHandler } from "./handlers/android_assetlinks";
import {
  handlerResetPasswordPage,
  handlerDeleteAccountPage,
  handlerEmailVerifiedPage,
} from "./handlers/pages";
import {
  handlerCreatePage,
  handlerDeletePage,
  handlerGetPage,
  handlerListPages,
  handlerReorderPages,
  handlerSavePage,
} from "./handlers/calendar_pages";
import {
  handlerCheckGoogleStatus,
  handlerGetGoogleCalendars,
  handlerRevokeGoogle,
} from "./handlers/google";
import {
  handlerCheckCaldavStatus,
  handlerConnectCaldav,
  handlerDisconnectCaldav,
} from "./handlers/caldav";
import {
  handlerDisconnectAccount,
  handlerDisconnectExternalCalendar,
  handlerSyncConnections,
} from "./handlers/connections";
import {
  handlerDeleteMusubiAccount,
  handlerFederationAccept,
  handlerFederationRotateToken,
  handlerGetFederationConnections,
  handlerInvitePage,
} from "./handlers/federation";
import { handlerFederationProxy } from "./handlers/federation_proxy";
import {
  handlerFederationConnect,
  handlerFederationPreview,
} from "./handlers/federation";
import { syncUser, drainEventOutbox, initializeSyncEngine } from "./sync/engine";
import { bootstrapProviderBudget, stopProviderBudget } from "./sync/provider_budget";
import { finishSyncWork, kickSyncWork, stopSyncWorkCoordinator } from "./sync/work_coordinator";
import { getExternalSyncUserIDs } from "@musubi/db";
import {
  middlewareMetrics,
  recordExternalSyncFailure,
  recordScheduledTaskSkip,
  startMetricsServer,
} from "./metrics";
import { startUsage } from "./usage_day";
import { startTelemetry } from "./telemetry/send";
import { dispatchDueReminders, pushEnabled } from "./reminder_dispatch";
import { drainPendingNotifications } from "./notification_dispatch";
import { monitored, nonOverlapping } from "./scheduling";
import { externalBackgroundPolicy, runDeliveryRecovery, startExternalBackground } from "./sync/background";
import { acquireApiSingletonLock, releaseApiSingletonLock } from "./singleton";
import { finishBeforeExit, finishWorkOnStop, isStopping, middlewareShutdown, SHUTDOWN_LIMIT_MS } from "./shutdown";
import { nameClientAddress, trustProxies } from "./middleware/proxy";
import { middlewareResponseHeaders } from "./middleware/response_headers";
import { middlewareSessionEnds, observeSessionEnds } from "./session_ends";
import { registerAccountDeletionWithdrawal } from "./provider_access";

const app = express();
// Only infrastructure addresses may supply X-Forwarded-For. Direct public
// clients remain keyed by their socket address for abuse limits.
trustProxies(app, config.api.trustedProxies);
const port = config.api.port;

const allowedOrigins = [
  config.api.url,
  ...(config.api.environment === "dev"
    ? [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:8081",
      ]
    : []),
];

// Sign in with Apple in a browser comes back as a cross-site POST from Apple's
// own domain (`response_mode=form_post`), so that one request carries
// `Origin: https://appleid.apple.com`. It is allowed for that single callback
// path and nowhere else — the request still has to pass Better Auth's state and
// origin checks, and no other endpoint has any business trusting Apple.
const APPLE_FORM_POST_ORIGIN = "https://appleid.apple.com";
const APPLE_CALLBACK_PATH = "/api/auth/callback/apple";

function originsFor(path: string) {
  return path === APPLE_CALLBACK_PATH
    ? [...allowedOrigins, APPLE_FORM_POST_ORIGIN]
    : allowedOrigins;
}

// Better Auth's own account-deletion route withdraws provider access too.
registerAccountDeletionWithdrawal();
observeSessionEnds();

// ── Middleware ────────────────────────────────────────────────────────────────

app.use(middlewareResponseHeaders);
// Before Better Auth and every limit: they all key on this one address.
app.use(nameClientAddress);

// First so even parser/CORS failures are measured and receive a correlation id.
app.use(middlewareMetrics);
app.use(middlewareLogHandler);
app.use(middlewareSessionEnds);
app.use(
  cors((req, done) => {
    const permitted = originsFor(req.path);
    done(null, {
      credentials: true,
      origin: (origin, callback) => {
        // No Origin header at all is a same-origin or non-browser caller (the
        // mobile app, curl), which this API serves by design.
        if (!origin || permitted.includes(origin)) {
          callback(null, true);
          return;
        }
        // Forbidden, not a crash: a request from somewhere we do not serve is an
        // answer, and logging it as a 500 buries real faults.
        callback(new ForbiddenError("Origin is not allowed to call this API."));
      },
    });
  }),
);
app.use(middlewareShutdown);
app.use(createJsonBodyParser());

// Better Auth owns everything under /api/auth (sign-in/up, sessions, reset).
app.all("/api/auth/{*any}", toNodeHandler(auth));

// ── Routes ────────────────────────────────────────────────────────────────────
// `wrap` adapts an async handler to Express: a rejected promise is forwarded to
// the error middleware (below) instead of crashing the process. Per route it's
// `requireAuth` first (dropped for the few public ones), then `wrap(handler)`.
// Grouped by resource to mirror docs/reference/server.mdx.
const wrap =
  (handler: (req: any, res: any) => Promise<unknown>): express.RequestHandler =>
  (req, res, next) => {
    finishBeforeExit(Promise.resolve(handler(req, res))).catch(next);
  };

// Clients address an occurrence of a series as "<uuid>_<timestamp>", but only
// the master is a row. Checked once here rather than in each handler: without
// it the id reaches Postgres, which rejects the cast and turns a client mistake
// into a 500 with a query in the log.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
app.param("eventId", (_req, _res, next, value: string) => {
  next(
    UUID.test(value)
      ? undefined
      : new BadRequestError("eventId must be an event id, not an occurrence."),
  );
});

// Server (public)
app.get("/api/v1/server", handlerServer);
app.get("/api/v1/server/ok", handlerServerStatus);

// Realtime — Server-Sent Events. Kept outside /api/v1 to match the client's
// EventSource URL (`${apiUrl}/api/stream`). Holds the connection open and
// registers it for the messages of member_notices.ts.
app.get("/api/stream", requireAuth, wrap(handlerStream));

// Federation (Musubi ↔ Musubi) — cross-server invite accept (public: the invite
// token is the credential) and the HTML hand-off page for invite links, so every
// server serves its own deep links (no dependency on the hosted domain).
// Public + creates accounts/tokens — cap per-IP so tokens can't be farmed or guessed.
app.post(
  "/api/v1/federation/accept",
  rateLimit(10, 15 * 60_000),
  wrap(handlerFederationAccept),
);
app.post(
  "/api/v1/federation/token/rotate",
  requireAuth,
  wrap(handlerFederationRotateToken),
);
app.get(
  "/api/v1/federation/connections",
  requireAuth,
  wrap(handlerGetFederationConnections),
);
// Preview + accept an invite on ANOTHER server. Both make this API fetch a
// request-supplied origin, so they are authenticated, SSRF-guarded and rate-limited.
app.get(
  "/api/v1/federation/preview",
  requireAuth,
  rateLimit(30, 15 * 60_000),
  wrap(handlerFederationPreview),
);
app.post(
  "/api/v1/federation/connect",
  requireAuth,
  rateLimit(10, 15 * 60_000),
  wrap(handlerFederationConnect),
);
// Federation gateway (ADR-005): clients reach a connected server through their
// own origin, so the member token never leaves the API. Rate-limited because it
// makes this server perform outbound requests.
app.all(
  "/api/v1/federation/s/:connectionId/{*rest}",
  requireAuth,
  rateLimit(300, 60_000),
  wrap(handlerFederationProxy),
);
app.get("/invite/:token", handlerInvitePage(config.api.url));
// Self-hosted auth pages — the reset/delete emails link here on this API's own
// origin, so nothing depends on the central website. Public, no auth (the token
// in the query string is the credential, read client-side).
app.get("/reset-password", handlerResetPasswordPage);
app.get("/delete-account", handlerDeleteAccountPage);
app.get("/email-verified", handlerEmailVerifiedPage);
// iOS universal links — must live at the domain root, public, no auth.
app.get(
  "/.well-known/apple-app-site-association",
  handlerAppleAppSiteAssociation,
);
// Android verified links use the Play app-signing certificate, never an upload key.
app.get(
  "/.well-known/assetlinks.json",
  createAndroidAssetLinksHandler(config.api.androidAppLinksSha256),
);
// The user's connections to other Musubi servers (member tokens, encrypted at
// rest) — stored home-side so a connection accepted on one device roams to all.
// Reading connections with their decrypted member token, and storing a
// client-supplied one, are gone (ADR-005 phase 4): `/federation/connections`
// lists them without a credential and `/federation/connect` is the only way one
// is created. A client that still calls the removed routes gets a 404 and falls
// back to its local registry, which is gentler than handing it token-less rows
// it would cache as valid.
app.delete(
  "/api/v1/users/connections/musubi",
  requireAuth,
  wrap(handlerDeleteMusubiAccount),
);

// Events
app.get("/api/v1/event-deliveries", requireAuth, wrap(handlerGetEventDeliveryInbox));
app.get("/api/v1/events", requireAuth, wrap(handlerGetEvents));
app.get("/api/v1/events/:eventId/delivery", requireAuth, wrap(handlerGetEventDelivery));
app.post("/api/v1/events/:eventId/delivery/:operationId/retry", requireAuth, rateLimit(30, 60_000, { byUser: true }), wrap(handlerRetryEventDelivery));
app.get("/api/v1/events/:eventId/delivery/:operationId/conflict", requireAuth, rateLimit(30, 60_000, { byUser: true }), wrap(handlerGetEventDeliveryConflict));
app.post("/api/v1/events/:eventId/delivery/:operationId/discard-alarm", requireAuth, rateLimit(30, 60_000, { byUser: true }), wrap(handlerDiscardEventAlarm));
app.post("/api/v1/events/:eventId/delivery/:operationId/resolve", requireAuth, rateLimit(30, 60_000, { byUser: true }), wrap(handlerResolveEventDelivery));
app.post("/api/v1/events", requireAuth, wrap(handlerCreateEvent));
app.post("/api/v1/events/time", requireAuth, wrap(handlerCreateEventTime));
app.patch("/api/v1/events", requireAuth, wrap(handlerUpdateEvent));
app.put("/api/v1/events/:eventId/time", requireAuth, wrap(handlerEditEventTime));
app.post("/api/v1/events/:eventId/scope", requireAuth, wrap(handlerEventScope));
app.get("/api/v1/events/:eventId/provider-state", requireAuth, wrap(handlerGetProviderEventState));
app.post("/api/v1/events/:eventId/provider-reminders", requireAuth, wrap(handlerProviderReminderEdit));
app.post("/api/v1/provider-organizer", requireAuth, wrap(handlerProviderOrganizer));
app.get("/api/v1/events/:eventId/outlook-move/options", requireAuth, wrap(handlerOutlookMoveOptions));
app.get("/api/v1/events/:eventId/outlook-move", requireAuth, wrap(handlerLatestOutlookMove));
app.post("/api/v1/outlook-moves/preview", requireAuth, wrap(handlerPreviewOutlookMove));
app.get("/api/v1/outlook-moves/:operationId", requireAuth, wrap(handlerReadOutlookMove));
app.post("/api/v1/outlook-moves/:operationId/start", requireAuth, wrap(handlerStartOutlookMove));
app.get("/api/v1/calendars/:calendarId/provider-organizer", requireAuth, wrap(handlerOrganizerCalendar));
app.post("/api/v1/events/:eventId/provider-rsvp", requireAuth, wrap(handlerProviderRsvpEdit));
// PUT deliberately uses the same strict PATCH contract: no legacy write bypass.
app.put("/api/v1/events", requireAuth, wrap(handlerUpdateEvent));
app.delete("/api/v1/events", requireAuth, wrap(handlerRemoveEvent));

// Tasks retain read URLs; revisioned mutations use an additive namespace.
registerTaskRoutes(app);

app.post("/api/v1/events/:eventId/link", requireAuth, wrap(handlerLinkEvent));
app.post("/api/v1/events/:eventId/fork", requireAuth, wrap(handlerForkEvent));
app.get(
  "/api/v1/events/:eventId/attendees",
  requireAuth,
  wrap(handlerGetAttendees),
);
app.put(
  "/api/v1/events/:eventId/attendance",
  requireAuth,
  wrap(handlerSetAttendance),
);
// Calendars — /google must stay before /:id (both one-segment GETs)
app.get("/api/v1/availability/sources", requireAuth, wrap(handlerAvailabilitySources));
app.put("/api/v1/availability/sources/:id", requireAuth, wrap(handlerAvailabilitySelection));
app.post("/api/v1/availability", requireAuth, wrap(handlerAvailability));
app.get("/api/v1/calendars", requireAuth, wrap(handlerGetCalendars));
app.get(
  "/api/v1/calendars/google",
  requireAuth,
  wrap(handlerGetGoogleCalendars),
);
// Public: possession of the (unguessable, expiring) invite token IS the
// credential — cross-server invitees have no session here yet.
app.get(
  "/api/v1/calendars/tokens/:token",
  rateLimit(30, 15 * 60_000),
  wrap(handlerGetCalendarFromToken),
);
app.get(
  "/api/v1/calendars/:id/export",
  requireAuth,
  wrap(handlerExportCalendar),
); // .ics snapshot
app.get("/api/v1/calendars/:id", requireAuth, wrap(handlerGetCalendar));
app.post("/api/v1/calendars", requireAuth, wrap(handlerCreateCalendar));
// Raw iCalendar body — its own text parser (the global 512 KB JSON cap is too small)
app.post(
  "/api/v1/calendars/import",
  requireAuth,
  express.text({ type: "*/*", limit: "10mb" }),
  wrap(handlerImportCalendar),
);
app.put("/api/v1/calendars", requireAuth, wrap(handlerUpdateCalendar));
app.delete("/api/v1/calendars", requireAuth, wrap(handlerRemoveCalendar));

// Members & invites
app.post(
  "/api/v1/calendars/invites",
  requireAuth,
  wrap(handlerCreateCalendarInvite),
);
app.get(
  "/api/v1/calendars/:calendarId/invites",
  requireAuth,
  wrap(handlerGetCalendarInvites),
);
app.delete(
  "/api/v1/calendars/invites/:inviteId",
  requireAuth,
  wrap(handlerRevokeInvite),
);
// Makes the server send mail to an address the caller chose, so it is capped
// per ACCOUNT — that is what an abuser has to keep creating, and an IP limit
// would both punish an office and miss a roaming phone.
app.post(
  "/api/v1/calendars/invites/:inviteId/send",
  requireAuth,
  rateLimit(20, 60 * 60_000, { byUser: true }),
  wrap(handlerSendCalendarInvite),
);
app.get(
  "/api/v1/calendars/:calendarId/members",
  requireAuth,
  wrap(handlerGetCalendarMembers),
);
app.post(
  "/api/v1/calendars/members/:calendarId",
  requireAuth,
  wrap(handlerJoinCalendar),
);
app.delete(
  "/api/v1/calendars/members/:calendarId",
  requireAuth,
  wrap(handlerLeaveCalendar),
);
app.put(
  "/api/v1/calendars/:calendarId/members/:userId",
  requireAuth,
  wrap(handlerSetMemberRole),
);
app.delete(
  "/api/v1/calendars/:calendarId/members/:userId",
  requireAuth,
  wrap(handlerKickMember),
);

// Reminders — one document per user (global default, per-calendar rules,
// per-event overrides). Clients resolve the schedule themselves from it with
// `resolveReminders` in @musubi/calendar; the server stores only the rules.
app.get("/api/v1/reminders", requireAuth, wrap(handlerGetReminders));
app.put(
  "/api/v1/reminders/calendars/:calendarId",
  requireAuth,
  wrap(handlerPutCalendarReminder),
);
app.put(
  "/api/v1/reminders/events/:eventId",
  requireAuth,
  wrap(handlerPutEventReminder),
);
app.delete(
  "/api/v1/reminders/events/:eventId",
  requireAuth,
  wrap(handlerDeleteEventReminder),
);

// Web push. The public VAPID key rides on /api/v1/server with the rest of the
// capabilities — a client that has to ask a second question to find out whether
// push exists will ask it on every load.
app.get(
  "/api/v1/push/subscriptions",
  requireAuth,
  wrap(handlerListPushSubscriptions),
);
app.post("/api/v1/push/subscriptions", requireAuth, wrap(handlerSubscribePush));
app.delete(
  "/api/v1/push/subscriptions",
  requireAuth,
  wrap(handlerUnsubscribePush),
);

// Users & connections
app.get("/api/v1/users/settings", requireAuth, wrap(handlerGetSettings));
app.put("/api/v1/users/settings", requireAuth, wrap(handlerSaveSettings));
app.get(
  "/api/v1/users/settings/document",
  requireAuth,
  wrap(handlerGetSettingsDocument),
);
app.patch("/api/v1/users/me/settings", requireAuth, wrap(handlerPatchSettings));

// Co tenhle uživatel ještě neviděl. Filtrování podle minVersion dělá klient:
// server neví, jaká verze se ho ptá.
app.get("/api/v1/announcements", requireAuth, wrap(handlerGetAnnouncements));

// Pages (private per-user view profiles). `reorder` before `:id` so the literal
// path can't be captured as an id.
app.get("/api/v1/pages", requireAuth, wrap(handlerListPages));
app.post("/api/v1/pages", requireAuth, wrap(handlerCreatePage));
app.put("/api/v1/pages/reorder", requireAuth, wrap(handlerReorderPages));
app.get("/api/v1/pages/:id", requireAuth, wrap(handlerGetPage));
app.patch("/api/v1/pages/:id", requireAuth, wrap(handlerSavePage));
app.delete("/api/v1/pages/:id", requireAuth, wrap(handlerDeletePage));

app.delete("/api/v1/users", requireAuth, wrap(handlerDeleteUser));
// Public: the emailed confirmation link lands on the website (no session); the
// token is the proof. Rate-limited against token guessing.
app.post(
  "/api/v1/users/delete/confirm",
  rateLimit(10, 15 * 60_000),
  wrap(handlerConfirmDeleteUser),
);
app.post("/api/v1/users/avatar", requireAuth, wrap(handlerUploadAvatar));
app.get(
  "/api/v1/users/connections/google",
  requireAuth,
  wrap(handlerCheckGoogleStatus),
);
app.post(
  "/api/v1/users/connections/google/revoke",
  requireAuth,
  wrap(handlerRevokeGoogle),
);
app.get(
  "/api/v1/users/connections/caldav",
  requireAuth,
  wrap(handlerCheckCaldavStatus),
);
app.post(
  "/api/v1/users/connections/caldav",
  requireAuth,
  wrap(handlerConnectCaldav),
);
app.delete(
  "/api/v1/users/connections/caldav",
  requireAuth,
  wrap(handlerDisconnectCaldav),
);
app.post(
  "/api/v1/users/connections/sync",
  requireAuth,
  wrap(handlerSyncConnections),
);
app.post(
  "/api/v1/users/connections/disconnect",
  requireAuth,
  wrap(handlerDisconnectAccount),
);
app.post(
  "/api/v1/users/connections/calendars/disconnect",
  requireAuth,
  wrap(handlerDisconnectExternalCalendar),
);
app.get("/api/v1/users/:userId/avatar", wrap(handlerGetAvatar)); // public — <Image> can't send auth headers

// ── Server ────────────────────────────────────────────────────────────────────
// Error middleware must be registered last so it catches everything above.
app.use(middlewareErrorHandler);

// Periodic cleanup of expired rows (Postgres has no native row TTL).
// Scheduling lives here (app concern); the deletes live in @musubi/db.
async function cleanupExpired() {
  const startedAt = performance.now();
  try {
    await deleteExpiredInvites();
    await deleteExpiredMemberTokens();
    await deleteExpiredSessions();
    await deleteExpiredProviderCooldowns();
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await purgeDeletedEvents(monthAgo);
    await purgeEventMutations(monthAgo);
    logger.debug("cleanup.completed", {
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    });
  } catch (e) {
    logger.error("cleanup.failed", { error: e });
    throw e;
  }
}

// Near-realtime external sync: poll every connected Google/CalDAV account on a
// schedule; syncUser broadcasts an SSE "external_sync" to affected members when
// something actually changed, and their clients run a silent delta refresh.
// Polling is the uniform answer here — true Google push (watch webhooks) needs a
// public HTTPS endpoint + channel renewal (self-host-unfriendly), and CalDAV has
// no push protocol at all. EXTERNAL_SYNC_INTERVAL_MIN=0 disables scheduled pulls.
async function syncExternalAccounts() {
  const startedAt = performance.now();
  try {
    const userIDs = await getExternalSyncUserIDs();
    // Enumerate/enqueue every account before waiting for any user's slow HTTP.
    // The single coordinator owns actual provider concurrency across users.
    const changedCalendars = (await Promise.all(userIDs.map(userID => syncUser(userID))))
      .reduce((total, changed) => total + changed.length, 0);
    const fields = {
      users: userIDs.length,
      changedCalendars,
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    };
    if (changedCalendars > 0) logger.info("sync.scheduler.completed", fields);
    else logger.debug("sync.scheduler.completed", fields);
  } catch (e) {
    recordExternalSyncFailure("scheduler", "all");
    logger.error("sync.scheduler.failed", {
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
      error: e,
    });
    throw e;
  }
}

// Event reminders for browsers that are not open. The clients ring for
// themselves while they are running; this covers the closed laptop. Every minute
// because a reminder is a promise about a specific minute — a five-minute tick
// would make "10 minutes before" mean somewhere between 5 and 10.
async function dispatchReminders() {
  const startedAt = performance.now();
  try {
    const { sent, users } = await dispatchDueReminders();
    const fields = {
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
      sent,
      users,
    };
    if (sent > 0) logger.info("reminders.dispatch.completed", fields);
    else logger.debug("reminders.dispatch.completed", fields);
  } catch (e) {
    logger.error("reminders.dispatch.failed", { error: e });
    throw e;
  }
}

const runCleanup = nonOverlapping(monitored("musubi-cleanup", 60, cleanupExpired), () => {
  recordScheduledTaskSkip("cleanup");
  logger.warn("cleanup.skipped", { reason: "previous_run_active" });
});

const runExternalSync = nonOverlapping(monitored("musubi-external-sync", config.api.externalSyncIntervalMin, syncExternalAccounts), () => {
  recordScheduledTaskSkip("external_sync");
  logger.warn("sync.scheduler.skipped", { reason: "previous_run_active" });
});

const runEventOutbox = nonOverlapping(async () => {
  await runDeliveryRecovery([
    { family: "events", run: drainEventOutbox },
    { family: "tasks", run: drainTaskOutbox },
    { family: "outlook_moves", run: drainOutlookMoves },
  ], (family) => {
    logger.error("sync.event_outbox.scheduler_failed", {
      family,
      code: "delivery-state-unavailable",
    });
  });
}, () => { recordScheduledTaskSkip("event_outbox"); });

const runReminders = nonOverlapping(monitored("musubi-reminders", 1, dispatchReminders), () => {
  recordScheduledTaskSkip("reminders");
  logger.warn("reminders.dispatch.skipped", { reason: "previous_run_active" });
});

// Emails about what other people did. Separate from the reminder tick on
// purpose: that one needs push keys, this one needs a mail server, and an
// install can have either, both or neither.
async function sendPendingNotifications() {
  try {
    const { sent } = await drainPendingNotifications();
    if (sent > 0) logger.info("notifications.sent", { emails: sent });
  } catch (e) {
    logger.error("notifications.drain_failed", { error: e });
    throw e;
  }
}

const runNotifications = nonOverlapping(monitored("musubi-notifications", 1, sendPendingNotifications), () => {
  recordScheduledTaskSkip("notifications");
  logger.warn("notifications.skipped", { reason: "previous_run_active" });
});

async function start() {
  assertEventTimeActivation(config.api.environment, config.api);
  // The dedicated PostgreSQL session lock makes the documented deployment
  // boundary fail-safe: a second API process sharing this DB does not serve
  // traffic with split SSE/rate-limit/scheduler state.
  await acquireApiSingletonLock();
  await migrateDatabase();
  await initializeEmailCapability();
  const server = createServer(app);
  finishWorkOnStop({
    server, logger, endStreams,
    // A write that waits for its provider's budget may do so for half of the
    // time, so that the other half is left to send and confirm it.
    finishWork: async () => { await finishSyncWork(Date.now() + SHUTDOWN_LIMIT_MS / 2); await emailsSettled(); },
    release: async () => { await flushTelemetry(2000); await releaseApiSingletonLock(); },
  });
  const syncPolicy = externalBackgroundPolicy({ pullIntervalMin: config.api.externalSyncIntervalMin,
    deliveryRecoveryMode: config.api.externalDeliveryRecoveryMode });
  initializeSyncEngine([
    ...(syncPolicy.pullEnabled ? ["pull" as const] : []),
    ...(syncPolicy.deliveryRecoveryEnabled ? ["event-delivery" as const, "task-delivery" as const, "outlook-move" as const] : []),
  ]);
  await bootstrapProviderBudget({ onRecovered: kickSyncWork });
  if (isStopping()) return;
  kickSyncWork();
  process.once("exit", () => { stopSyncWorkCoordinator(); stopProviderBudget(); });

  server.listen(port, "0.0.0.0", () => {
    logger.info("server.started", {
      port,
      environment: config.api.environment,
      deploymentMode: "single-replica",
      logLevel: config.api.logLevel,
      externalSyncIntervalMin: config.api.externalSyncIntervalMin,
      externalDeliveryRecoveryMode: config.api.externalDeliveryRecoveryMode,
      syncOperationV1EncoderEnabled: config.api.syncOperationV1EncoderEnabled,
      syncOperationProfileVersion: "sync-profile-v1",
    });
  });

  void runMemberConversions();

  if (config.api.metricsPort > 0) {
    startMetricsServer(config.api.metricsPort);
  } else {
    logger.info("metrics.server.disabled");
  }

  void runCleanup(); // run once at boot (setInterval's first tick is delayed)
  setInterval(() => void runCleanup(), 60 * 60 * 1000);
  startUsage();
  void startTelemetry();

  if (pushEnabled()) {
    logger.info("reminders.dispatch.enabled");
    setInterval(() => void runReminders(), 60_000);
  } else {
    // Not a warning: a server with no VAPID keys is a valid, complete install.
    // Its clients still remind themselves while they are open.
    logger.info("reminders.dispatch.disabled", { reason: "no_vapid_keys" });
  }

  if (canSendEmail()) {
    logger.info("notifications.enabled");
    setInterval(() => void runNotifications(), 60_000);
  } else {
    logger.info("notifications.disabled", { reason: "no_smtp" });
  }

  const background = startExternalBackground({
    pullIntervalMin: config.api.externalSyncIntervalMin,
    deliveryRecoveryMode: config.api.externalDeliveryRecoveryMode,
  }, {
    runPull: runExternalSync,
    runDeliveryRecovery: runEventOutbox,
    every: (callback, intervalMs) => { setInterval(callback, intervalMs); },
  });
  logger.info(background.deliveryRecoveryEnabled
    ? "sync.delivery_recovery.enabled"
    : "sync.delivery_recovery.disabled", {
    mode: config.api.externalDeliveryRecoveryMode,
    intervalSec: background.deliveryRecoveryEnabled ? 15 : 0,
  });
  if (background.pullEnabled) {
    logger.info("sync.scheduler.enabled", {
      intervalMin: config.api.externalSyncIntervalMin,
    });
  } else {
    logger.info("sync.scheduler.disabled");
  }
}

void start().catch(async (error) => {
  logger.error("server.start_failed", { error });
  await flushTelemetry(2000);
  process.exit(1);
});
