import { cleanProviderOAuthTokens, oauthConnectionCheck } from "@musubi/db";
import type { Request, Response } from "express";
import { syncUser } from "../sync/engine";
import { initialSyncError } from "../sync/read_access_lost";
import { collectProviderGrants, withdrawProviderGrants } from "../provider_access";

export async function handlerCheckGoogleStatus(req: Request, res: Response) {
  const result = await oauthConnectionCheck(req.user!.id, "google");
  res.status(200).json(result);
}

export async function handlerRevokeGoogle(req: Request, res: Response) {
  // Legacy endpoint has no accountId and is intentionally provider-wide.
  const grants = await collectProviderGrants(req.user!.id, { provider: "google" }).catch(() => []);
  await cleanProviderOAuthTokens(req.user!.id, "google");
  const providers = await withdrawProviderGrants(grants, "disconnected");

  res.status(200).json({ providers });
}

export async function handlerGetGoogleCalendars(req: Request, res: Response) {
  try {
    await syncUser(req.user!.id, { provider: "google", throwOnError: true });
  } catch (error) {
    throw initialSyncError("Google connected, but its initial sync failed.", error);
  }

  res.sendStatus(200);
}
