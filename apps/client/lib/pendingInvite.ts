import type { Href } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { isInviteToken } from "@musubi/types";

const PENDING_INVITE_KEY = "musubi_pending_invite";

export type PendingInvite = {
  token: string;
  server?: string;
};

/**
 * The token of an opened invite link, or null when the route param is not a
 * token the server issues.
 */
export function inviteTokenFromParam(param: string | string[] | undefined): string | null {
  const token = typeof param === "string" ? param : param?.[0];
  return isInviteToken(token) ? token : null;
}

/**
 * Reads a stored invite. The token and server came from an invite link, so
 * they are outside input: anything but a token the server issues and an
 * optional server string is refused.
 */
export function parsePendingInvite(raw: string): PendingInvite {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object") throw new Error("The stored invitation is not an object.");
  const { token, server } = value as Record<string, unknown>;
  if (!isInviteToken(token)) throw new Error("The stored invitation has no valid token.");
  if (server !== undefined && typeof server !== "string") throw new Error("The stored invitation has an invalid server.");
  return { token, ...(server ? { server } : {}) };
}

/**
 * The invite screen for a stored invite. The pathname is always the invite
 * route. The token is one the server issues (hex digits and dashes), so it is
 * a single path segment that the router cannot read as another route; the
 * server travels as an encoded query param.
 */
export function pendingInviteHref(invite: PendingInvite): Href {
  return {
    pathname: "/invite/[token]",
    params: {
      token: invite.token,
      ...(invite.server ? { server: invite.server } : {}),
      afterAuth: "1",
    },
  };
}

export async function rememberPendingInvite(invite: PendingInvite) {
  await SecureStore.setItemAsync(PENDING_INVITE_KEY, JSON.stringify(invite));
}

export async function takePendingInviteHref(): Promise<Href | null> {
  try {
    const raw = await SecureStore.getItemAsync(PENDING_INVITE_KEY);
    if (!raw) return null;

    await SecureStore.deleteItemAsync(PENDING_INVITE_KEY);
    return pendingInviteHref(parsePendingInvite(raw));
  } catch (error) {
    console.warn("Could not restore the pending invitation:", error);
    return null;
  }
}
