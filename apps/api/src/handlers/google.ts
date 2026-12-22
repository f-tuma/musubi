import { cleanProviderOAuthTokens, oauthConnectionCheck } from "@musubi/db";
import { BadRequestError } from "@musubi/types";
import type { Request, Response } from "express";
import { syncUser } from "../sync/engine";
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
    const detail = error instanceof Error ? ` ${error.message}` : "";
    throw new BadRequestError(`Google connected, but its initial sync failed.${detail}`);
  }

  res.sendStatus(200);
}
