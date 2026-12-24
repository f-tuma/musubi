import { Request, Response } from "express";
import {
  getCaldavAccountsByUser,
  removeExternalAccountData,
  saveCaldavAccount,
} from "@musubi/db";
import { BadRequestError } from "@musubi/types";
import { logger } from "@musubi/config";
import { encryptSecret } from "../sync/crypto";
import { createCaldavClient } from "../sync/caldav_client";
import { syncUser } from "../sync/engine";
import { withPreconnectionBudgetScope } from "../sync/provider_budget";
import { syncDeferral } from "../sync/sync_outcome";
import {
  ConnectedWithUnreadCalendars,
  emptyCalendarReadReport,
  initialSyncError,
  unreadCalendars,
} from "../sync/read_access_lost";

export async function handlerConnectCaldav(req: Request, res: Response) {
  // Trim: pasted app-specific passwords routinely carry a trailing space/newline
  // from the mobile clipboard, and Apple answers that with a bare 401.
  const serverUrl = (req.body?.serverUrl as string | undefined)?.trim();
  const username = (req.body?.username as string | undefined)?.trim();
  const password = (req.body?.password as string | undefined)?.trim();
  if (!serverUrl || !username || !password) {
    throw new BadRequestError("serverUrl, username and password are required...");
  }

  // Verify credentials by attempting discovery before storing anything.
  try {
    await withPreconnectionBudgetScope("caldav", async () => {
      const client = await createCaldavClient(serverUrl, username, password);
      await client.fetchCalendars();
    });
  } catch (err) {
    logger.warn("caldav.connect.discovery_failed", {
      userId: req.user!.id,
      serverOrigin: safeOrigin(serverUrl),
      error: err,
    });
    throw new BadRequestError("Could not connect to CalDAV server — check URL and credentials. (iCloud requires an app-specific password.)");
  }

  const account = await saveCaldavAccount(req.user!.id, serverUrl, username, encryptSecret(password));

  // 200 means the initial import finished. Explicit scheduler waits retain the
  // saved connection and durable work, but return 202 rather than claiming an
  // import completed. Genuine native failures must still reject the request.
  const report = emptyCalendarReadReport();
  try {
    await syncUser(req.user!.id, { provider: "caldav", accountId: account.id, throwOnError: true, report });
  } catch (err) {
    const pending = syncDeferral(err);
    if (pending) {
      logger.info("caldav.connect.initial_sync_pending", { reason: pending.reason, retryAtMs: pending.retryAtMs });
      res.status(202).json({ status: "pending", retryAt: new Date(pending.retryAtMs).toISOString() });
      return;
    }
    logger.warn("caldav.connect.initial_sync_failed", {
      userId: req.user!.id,
      accountId: account.id,
      serverOrigin: safeOrigin(serverUrl),
      error: err,
    });
    const answer = initialSyncError("Credentials were accepted, but the initial calendar sync failed.", err);
    const unread = unreadCalendars(report);
    // The account stays saved: newer clients show it with what was not read.
    if (unread.length > 0)
      throw new ConnectedWithUnreadCalendars(answer, { id: account.id, readCalendars: report.read, unreadCalendars: unread });
    throw answer;
  }
  // Discovery passes over a calendar that Musubi may not read (one shared as
  // free/busy only). Nothing failed, so the connect succeeded as before; the
  // answer names those calendars for the clients that read it.
  if (report.passedOver.length > 0) {
    res.status(200).json({ connectedAccount: { id: account.id, readCalendars: report.read, unreadCalendars: unreadCalendars(report) } });
    return;
  }

  res.sendStatus(200);
}

function safeOrigin(serverUrl: string) {
  try { return new URL(serverUrl).origin; }
  catch { return "invalid-url"; }
}

export async function handlerCheckCaldavStatus(req: Request, res: Response) {
  const accounts = await getCaldavAccountsByUser(req.user!.id);
  res.status(200).json({ accounts }); // [{ id, serverUrl, username }]
}

export async function handlerDisconnectCaldav(req: Request, res: Response) {
  const accountId = (req.body?.accountId ?? req.query.accountId) as string | undefined;
  if (!accountId) throw new BadRequestError("accountId is required...");

  // Mirrors, events, opt-out tombstones, and credentials commit together.
  await removeExternalAccountData("caldav", req.user!.id, accountId);
  res.sendStatus(200);
}
