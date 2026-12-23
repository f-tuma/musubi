import { auth } from "@musubi/auth";

type BetterAuthUser = typeof auth.$Infer.Session.user;

declare global {
  namespace Express {
    interface Request {
      user?: BetterAuthUser;
      /** Unset for a member from another server, who has a token instead. */
      sessionID?: string;
      requestId: string;
    }
  }
}
