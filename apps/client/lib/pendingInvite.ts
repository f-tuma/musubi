import type { Href } from "expo-router";
import * as SecureStore from "expo-secure-store";

const PENDING_INVITE_KEY = "musubi_pending_invite";

export type PendingInvite = {
  token: string;
  server?: string;
};

/**
 * Reads a stored invite. The token and server came from an invite link, so
 * they are outside input: anything but a non-empty token and an optional
 * server string is refused.
 */
export function parsePendingInvite(raw: string): PendingInvite {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object") throw new Error("The stored invitation is not an object.");
  const { token, server } = value as Record<string, unknown>;
  if (typeof token !== "string" || token.length === 0) throw new Error("The stored invitation has no token.");
  if (server !== undefined && typeof server !== "string") throw new Error("The stored invitation has an invalid server.");
  return { token, ...(server ? { server } : {}) };
}

/**
 * The invite screen for a stored invite. The pathname is always the invite
 * route; the token and server travel as params, which the router encodes, so
 * no value in them can select another route.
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
