import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { refreshAccessToken } from "better-auth/oauth2";
import { bearer, emailOTP } from "better-auth/plugins";
import { expo } from "@better-auth/expo";
import { accountDeletionObserver } from "./provider-access-observer";
import { sessionEndObserver } from "./session-end-observer";
import { calendarAwareAdapter } from "./calendar-aware-adapter";
import { clientAddressOptions } from "./client-address";
import {
  createCalendar,
  ensureDefaultPage,
  getUserSettings,
  hasProviderSyncScopes,
  isAwaitingConversion,
  isExternalUser,
  markOAuthAccountActive,
  releaseContactAddress,
} from "@musubi/db";
import { config, isFederatedAddress, isSignUpAllowed, logger } from "@musubi/config";
import { defaultPageConfig, PERSONAL_CALENDAR_COLOR } from "@musubi/types";
import {
  sendEmail,
  getPasswordResetHtml,
  getDeleteAccountHtml,
  getVerifyEmailHtml,
  getChangeEmailHtml,
  getSignInCodeHtml,
} from "@musubi/emails";
import {
  EMAIL_LINK_SECONDS,
  addressConfirmed,
  addressProved,
  finishRequest,
  guardAccounts,
  guardNewSession,
  guardSessionRemoval,
  guardUserUpdate,
  noteProviderAccount,
  noteRequestStart,
  noteSpent,
  validateProviderUser,
} from "./account-ownership";
import { guardLinkReturn } from "./link-return";
import { isStoredTokenReadable } from "./stored-token";
import { refuseUnfinished } from "./unfinished-account";
import { withVerifiedLanding } from "./verified_landing";
import {
  appleClientSecret,
  appleWebConfigured,
  type AppleWebCredentials,
} from "./apple_secret";

const appleWeb: AppleWebCredentials = {
  keyId: config.social.appleKeyID,
  privateKey: config.social.applePrivateKey,
  servicesId: config.social.appleServicesID,
  teamId: config.social.appleTeamID,
};
export const appleWebSignInEnabled = appleWebConfigured(appleWeb);

/**
 * What Apple's revocation endpoint needs to end a grant issued to the browser
 * flow: the Services ID and a freshly signed client secret. Null when the
 * browser flow is not configured, in which case no row holds an Apple token.
 */
export function appleRevocationClient() {
  return appleWebSignInEnabled
    ? { clientId: appleWeb.servicesId, clientSecret: appleClientSecret(appleWeb) }
    : null;
}

export { observeAddressProof } from "./address-proof-observer";
export { observeSessionEnd } from "./session-end-observer";
export { observeAccountDeletion, type AccountDeletionObserver, type RemovedProviderAccount } from "./provider-access-observer";

function refuseFederatedAddress(email: string) {
  if (!isFederatedAddress(email)) return;
  throw new APIError("BAD_REQUEST", {
    code: "RESERVED_EMAIL",
    message: "This email address is reserved. Use another one.",
  });
}

/**
 * A verified local address is not another server's contact data. Runs after a
 * change of the account and after every sign-in, so a failure is repaired by the
 * next one; until then event mail skips such a contact address.
 */
async function releaseProvedAddress(userId: string) {
  try {
    await releaseContactAddress(userId);
  } catch (e) {
    // The account and session are already stored, so the sign-in goes on.
    logger.error("auth.user.release_contact_failed", { userId, error: e });
  }
}

export const auth = betterAuth({
  database: calendarAwareAdapter,
  baseURL: config.api.url,
  advanced: {
    cookiePrefix: config.security.devAuthCookiePrefix,
    // As long as the state it belongs to. Better Auth ends the cookie after half
    // of that, and whoever takes longer at the provider could not finish.
    cookies: { state: { attributes: { maxAge: 10 * 60 } } },
    ipAddress: clientAddressOptions,
  },
  // A session row says within an hour when its person was last here; usage
  // statistics count active people from it. A sign-in still ends 7 days after
  // that moment.
  session: { updateAge: 60 * 60 },
  // Better Auth adds the server's own origin from BETTER_AUTH_URL; no other
  // website is trusted.
  trustedOrigins: [
    "musubi://",
    // Apple returns the browser flow as a cross-site POST from its own domain
    // (`response_mode=form_post`), so the origin check has to know it.
    "https://appleid.apple.com",
    ...(config.api.environment === "dev"
      ? [
          "http://localhost:3000",
          "http://127.0.0.1:3000",
          "exp://", // Trust all Expo URLs (prefix matching)
          "exp://**", // Trust all Expo URLs (wildcard matching)
          "exp://192.168.*.*:*/**", // Trust 192.168.x.x IP range with any port and path
          "exp://10.0.2.2:*/**",
        ]
      : []),
  ],
  emailAndPassword: {
    enabled: true,
    // Off unless the operator asks for it (REQUIRE_EMAIL_VERIFICATION), because
    // a server with no SMTP would create accounts nobody could ever sign into.
    // The config layer refuses that combination at boot.
    requireEmailVerification: config.security.requireEmailVerification,
    // Whoever knew the old password may still be signed in.
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, token }, _) => {
      // Served by this API on its own origin (apps/api handlers/pages.ts), so
      // self-hosters don't depend on the central website.
      const customUrl = `${config.api.url}/reset-password?token=${token}`;
      await sendEmail(
        user.email,
        "Reset your password",
        getPasswordResetHtml(user.name, customUrl, "1 hour"),
      );
    },
  },
  emailVerification: {
    // Send on both events, so nobody is stuck: on sign-up because that is when
    // the address is claimed, and on a refused sign-in because that is when the
    // person notices — including every account that predates the flag being
    // turned on, whose `emailVerified` is false through no fault of its own.
    sendOnSignUp: config.security.requireEmailVerification,
    sendOnSignIn: config.security.requireEmailVerification,
    // The click signs in too, but only where the person signed up. Better Auth
    // does not tell the browsers apart: finishRequest does it.
    autoSignInAfterVerification: false,
    expiresIn: EMAIL_LINK_SECONDS, // same as password reset and account deletion
    beforeEmailVerification: addressProved,
    afterEmailVerification: addressConfirmed,
    sendVerificationEmail: async ({ user, url }) => {
      await sendEmail(
        user.email,
        "Confirm your email",
        getVerifyEmailHtml(user.name, withVerifiedLanding(url), "1 hour"),
      );
    },
  },
  socialProviders: {
    google: {
      clientId: [config.social.googleWebClientID],
      clientSecret: config.social.googleClientSecret,
      accessType: "offline",
      prompt: "select_account consent",
    },
    microsoft: {
      clientId: config.social.microsoftClientID,
      clientSecret: config.social.microsoftClientSecret,
      tenantId: config.social.microsoftTenantID,
      prompt: "select_account",
      // Better Auth's default Microsoft refresh requests identity scopes only.
      // Omit scope to retain the actual calendar/optional Tasks grant instead.
      refreshAccessToken: (refreshToken) => refreshAccessToken({
        refreshToken,
        options: {
          clientId: config.social.microsoftClientID,
          clientSecret: config.social.microsoftClientSecret,
        },
        tokenEndpoint: `https://login.microsoftonline.com/${config.social.microsoftTenantID}/oauth2/v2.0/token`,
      }),
    },
    apple: {
      // Two registrations for one provider. The Services ID goes first because
      // Better Auth takes the primary client id for the browser redirect; the
      // bundle id stays in the list, and in `audience`, so the phone's identity
      // token still verifies. With no Services ID this is exactly what it was
      // before: the bundle id, native flow only.
      clientId: appleWebSignInEnabled
        ? [config.social.appleServicesID, config.social.appleClientID]
        : config.social.appleClientID,
      audience: [
        config.social.appleServicesID,
        config.social.appleClientID,
      ].filter(Boolean),
      appBundleIdentifier: "dev.frgtn.musubi",
      // A getter, not a value: Apple wants a JWT signed with the .p8 key, and a
      // fresh one per exchange is what keeps a server that has been up for six
      // months from waking up unable to sign anyone in. Empty when the browser
      // flow is not set up — then no client ever offers the button.
      get clientSecret() {
        return appleWebSignInEnabled ? appleClientSecret(appleWeb) : "";
      },
    },
  },
  account: {
    // Encrypt OAuth access/refresh tokens at rest, keyed by the auth secret
    // (outside the DB). Our sync layer reads these columns directly, so it
    // decrypts with the same key (./stored-token).
    encryptOAuthTokens: true,
    additionalFields: {
      syncStatus: {
        type: "string",
        required: false,
        defaultValue: "active",
        input: false,
        returned: false,
      },
      syncErrorCode: {
        type: "string",
        required: false,
        input: false,
        returned: false,
      },
      syncErrorSubtype: {
        type: "string",
        required: false,
        input: false,
        returned: false,
      },
      syncDisabledAt: {
        type: "date",
        required: false,
        input: false,
        returned: false,
      },
    },
    accountLinking: {
      enabled: true,
      // Let a signed-in user connect additional accounts (e.g. a 2nd Google
      // account) whose email differs from their Musubi login. This applies to
      // linkSocial only: a sign-in finds its account by the same address.
      allowDifferentEmails: true,
      // Microsoft doesn't send the email_verified claim by default, and
      // better-auth refuses linkSocial for unverified-email accounts from
      // providers outside this list. The list also covers sign-in, where the
      // address is the only evidence: validateProviderUser refuses that case.
      trustedProviders: ["microsoft"],
    },
  },
  user: {
    validateUserInfo: validateProviderUser,
    // Read with every session, where the adapter refuses an unfinished account.
    additionalFields: {
      homeServer: { type: "string", required: false, input: false, returned: false },
    },
    changeEmail: {
      enabled: true,
      // Who gets asked depends on where the trust is. A verified address is the
      // one the account already proved, so the approval goes THERE — otherwise a
      // stolen session could quietly move the account somewhere the owner cannot
      // reach. An unverified address proves nothing, so Better Auth falls
      // through to verifying the new one instead, which at least proves that.
      sendChangeEmailConfirmation: async ({ newEmail, url, user }) => {
        await sendEmail(
          user.email,
          "Approve your new email address",
          getChangeEmailHtml(
            user.name,
            newEmail,
            withVerifiedLanding(url),
            "1 hour",
          ),
        );
      },
    },
    deleteUser: {
      enabled: true,
      // Email-confirmed deletion. When this is set, the initial request only
      // sends the email (and returns before the "fresh session" check), so the
      // stale-session 500 no longer applies. The emailed link lands on the
      // website, which completes deletion token-only via /users/delete/confirm.
      deleteTokenExpiresIn: 60 * 60, // 1 hour, same as password reset
      // Better Auth's own deletion route; the API's confirm handler calls the
      // same observer itself. Neither may stop a deletion.
      beforeDelete: async (user) => {
        await accountDeletionObserver()?.before(user.id);
      },
      afterDelete: async (user) => {
        await accountDeletionObserver()?.after(user.id);
      },
      sendDeleteAccountVerification: async ({ user, token }) => {
        // Served by this API on its own origin (apps/api handlers/pages.ts).
        const url = `${config.api.url}/delete-account?token=${token}`;
        await sendEmail(
          user.email,
          "Confirm account deletion",
          getDeleteAccountHtml(user.name, url, "1 hour"),
        );
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      await noteRequestStart(ctx);
      await guardLinkReturn(ctx);
      // The update hook below refuses the stored change. Refusing the request too
      // tells the person now, instead of after they approved it by mail.
      if (ctx.path === "/change-email" && typeof ctx.body?.newEmail === "string")
        refuseFederatedAddress(ctx.body.newEmail);
    }),
    after: finishRequest,
  },
  databaseHooks: {
    verification: { delete: { after: noteSpent } },
    account: {
      create: guardAccounts.create,
      delete: guardAccounts.delete,
      update: {
        ...guardAccounts.update,
        after: async (account, ctx?) => {
          // Null when a proof of the address removed the row meanwhile.
          if (!account) return;
          noteProviderAccount(account, ctx);
          // A successful OAuth relink writes a fresh refresh token to the
          // existing Better Auth account. Re-enable provider sync without
          // requiring the user to delete their mirrored calendars. A sign-in that
          // brought no refresh token leaves the stored one, which must be readable.
          if (
            account.refreshToken &&
            hasProviderSyncScopes(account.providerId, account.scope ?? "") &&
            account.syncStatus === "reconnect_required" &&
            await isStoredTokenReadable((await auth.$context).secretConfig, account.refreshToken)
          ) {
            await markOAuthAccountActive(
              account.userId,
              account.providerId,
              account.accountId,
            );
          }
        },
      },
    },
    user: {
      create: {
        // The one door every new account passes: password sign-up, email code
        // and social sign-in all create the user here. Federated shadow users
        // are made outside Better Auth; the session hook keeps them out.
        before: async (user) => {
          refuseFederatedAddress(user.email);
          if (!isSignUpAllowed(config.security.signUpAllowlist, user.email)) {
            throw new APIError("FORBIDDEN", {
              code: "SIGN_UP_DISABLED",
              message: "This server does not accept new accounts.",
            });
          }
        },
        // Every new user (email OR social sign-in) gets a personal calendar —
        // undeletable, non-transferable, the default home for future features.
        after: async (user) => {
          try {
            await createCalendar({
              name: user.name?.trim() || "Personal",
              color: PERSONAL_CALENDAR_COLOR,
              creatorID: user.id,
              isDefault: true,
            });
          } catch (e) {
            // Never block registration on this; onboarding self-heals a miss.
            logger.error("auth.signup.personal_calendar_failed", {
              userId: user.id,
              error: e,
            });
          }
          try {
            // Materialize the settings row now (onboarded=false) so the client's
            // first GET returns it and the onboarding gate fires — relying on a
            // lazy create left new users with no row (and PUT settings 404s).
            await getUserSettings(user.id);
          } catch (e) {
            logger.error("auth.signup.settings_failed", {
              userId: user.id,
              error: e,
            });
          }
          try {
            // Give the user their default "My calendar" Page up front. Existing
            // users self-heal lazily on their first GET /pages instead.
            await ensureDefaultPage(user.id, {
              name: "My calendar",
              config: defaultPageConfig("month"),
            });
          } catch (e) {
            logger.error("auth.signup.default_page_failed", {
              userId: user.id,
              error: e,
            });
          }
        },
      },
      update: {
        before: async (changes, ctx) => {
          if (changes.email) refuseFederatedAddress(changes.email);
          return guardUserUpdate(changes, ctx);
        },
        after: (user) => releaseProvedAddress(user.id),
      },
    },
    session: {
      delete: { before: guardSessionRemoval, after: async ({ userId }) => sessionEndObserver()?.(userId) },
      create: {
        // Shadow users stand in for accounts on another server and authenticate
        // with member tokens only. Their own address cannot receive mail, so no
        // sign-in resolves to one; a session on such a row is refused anyway.
        before: async (session) => {
          if (await isExternalUser(session.userId)) {
            throw new APIError("FORBIDDEN", {
              code: "EXTERNAL_USER",
              message: "This account belongs to another Musubi server.",
            });
          }
          refuseUnfinished(await isAwaitingConversion(session.userId));
        },
        after: async (session, ctx) => {
          await guardNewSession(session, ctx);
          await releaseProvedAddress(session.userId);
        },
      },
    },
  },
  plugins: [
    bearer(),
    expo(),
    // Passwordless sign-in by emailed code. The code proves the address without
    // asking the user to create another password.
    emailOTP({
      // Ten minutes: long enough to switch to a phone and read the mail, short
      // enough that a code left in an inbox is not a standing key.
      expiresIn: 10 * 60,
      // A fully closed server has nobody new to mail a code to.
      disableSignUp: config.security.signUpAllowlist?.length === 0,
      sendVerificationOTP: async ({ email, otp }) => {
        await sendEmail(
          email,
          `${otp} is your Musubi code`,
          getSignInCodeHtml(otp, "10 minutes"),
        );
      },
    }),
  ],
});
