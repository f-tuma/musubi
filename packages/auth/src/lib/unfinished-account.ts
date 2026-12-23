import { APIError } from "better-auth/api";

/** The answer while an account that an upgrade made local waits for finishMemberConversions. */
export const ACCOUNT_NOT_READY = {
  code: "ACCOUNT_NOT_READY",
  message: "Your account is being updated after a server upgrade. Try again in a few minutes.",
};

/** 423, not 401 or 403: the clients keep the session and their data, and it works again afterwards. */
export function refuseUnfinished(unfinished: boolean) {
  if (unfinished) throw new APIError("LOCKED", ACCOUNT_NOT_READY);
}
