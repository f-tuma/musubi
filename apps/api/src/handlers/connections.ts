import type { Request, Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { auth, finishLink } from "@musubi/auth";
import {
  cleanOAuthAccountTokens,
  disableExternalCalendar,
  getOAuthCredentials,
  removeExternalAccountData,
} from "@musubi/db";
import { BadRequestError } from "@musubi/types";
import { logger } from "@musubi/config";
import { collectProviderGrants, withdrawProviderGrants, type ProviderGrant } from "../provider_access";
import { notifyCalendarMembers } from "./stream";
import { syncUser } from "../sync/engine";
import { CalendarReadAccessLost } from "../sync/read_access_lost";
import { z } from "zod";

const syncRequest = z
  .object({
    provider: z.enum(["google", "microsoft", "caldav"]).optional(),
    accountId: z.string().min(1).optional(),
  })
  .strict()
  .refine((input) => !input.accountId || !!input.provider);

// OAuth callbacks know the provider, not necessarily the newly linked account.
// An explicit accountId narrows discovery too; an empty body refreshes all of
// this session user's connected providers.
export async function handlerSyncConnections(req: Request, res: Response) {
  const parsed = syncRequest.safeParse(req.body ?? {});
  if (!parsed.success)
    throw new BadRequestError("Invalid provider/account sync request");
  // The phone app asks for this right after the provider's page, and only its
  // own session may complete that connection.
  const forgetClaim = await finishLink(fromNodeHeaders(req.headers), req.user!.id, { connecting: parsed.data.provider !== undefined });
  if (forgetClaim) res.append("set-cookie", forgetClaim);
  try {
    await syncUser(req.user!.id, { ...parsed.data, throwOnError: true });
  } catch (error) {
    if (error instanceof CalendarReadAccessLost) throw error;
    throw new BadRequestError(
      "Connected, but the calendar sync failed. Please retry.",
    );
  }
  res.sendStatus(200);
}

const DISCONNECT_PROVIDERS = new Set(["caldav", "google", "microsoft"]);

// Disconnect one connected account of a provider: remove the account's mirrored
// Musubi calendars and drop its credentials, then withdraw the grant at the
// provider where the provider allows it and no other user's row on this server
// uses the same provider account. Everything is scoped to the given accountId,
// so a second connected Google account is untouched.
export async function handlerDisconnectAccount(req: Request, res: Response) {
  const { provider, accountId } = req.body ?? {};
  if (!provider || !accountId)
    throw new BadRequestError("provider and accountId are required...");
  if (!DISCONNECT_PROVIDERS.has(provider))
    throw new BadRequestError("Unsupported provider");

  // What is needed to withdraw this account's grant at the provider, read
  // before the credentials go. The disconnect proceeds whether or not this
  // works.
  let grants: ProviderGrant[] = [];
  try {
    grants = await collectProviderGrants(req.user!.id, { provider, accountID: accountId });
  } catch {
    logger.warn("provider_access.collect_failed", { reason: "disconnected" });
  }

  // Always remove local state, even if revoke or credential lookup threw.
  await removeExternalAccountData(provider, req.user!.id, accountId);
  if (provider !== "caldav") {
    // OAuth providers (google, ...) — unlink this specific account from Better
    // Auth. Better Auth refuses to unlink the user's LAST account (it would
    // lock them out of login) and also requires a fresh session. The calendar
    // should disconnect regardless — its mirrored calendars are already gone
    // above — so on refusal fall back to clearing this provider's stored
    // tokens/scope: sync stops, but the login account survives.
    try {
      // Better Auth 1.7 selects the local account row, not the provider-side id.
      const linked = await getOAuthCredentials(req.user!.id, provider, accountId);
      if (!linked) throw new Error("OAuth account not found");
      await auth.api.unlinkAccount({
        body: { accountId: linked.id },
        headers: new Headers(req.headers as Record<string, string>),
      });
    } catch {
      await cleanOAuthAccountTokens(req.user!.id, provider, accountId);
    }
  }

  // Local state is gone. Now the provider is asked, within a fixed time. A
  // grant that a row of another user here still uses is left in place.
  // The person is told what happened, so that access left at the provider
  // does not go unnoticed.
  const providers = await withdrawProviderGrants(grants, "disconnected");

  res.status(200).json({ providers });
}

// Opt ONE external calendar out of sync without disconnecting its account: the
// local mirror + events are dropped, a tombstone stays so discovery won't re-
// import it, and the calendar is left untouched on the provider. This is the
// only way to get rid of a read-only mirror (holidays, a calendar you were
// invited to as viewer) — deleting those isn't allowed, and they aren't yours
// to delete on the provider.
export async function handlerDisconnectExternalCalendar(
  req: Request,
  res: Response,
) {
  const { calendarId } = req.body ?? {};
  if (!calendarId) throw new BadRequestError("calendarId is required");

  const row = await disableExternalCalendar(req.user!.id, calendarId);
  if (!row)
    throw new BadRequestError("Not an external calendar you can disconnect");

  notifyCalendarMembers([req.user!.id], "calendar_removed", { id: calendarId });
  res.status(200).json({ id: calendarId });
}
