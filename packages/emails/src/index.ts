import { config, isFederatedAddress, logger } from "@musubi/config";
import nodemailer from "nodemailer";
import { logoAttachment } from "./brand";

export { getPasswordResetHtml } from "./password_reset";
export { getDeleteAccountHtml } from "./delete_account";
export { getVerifyEmailHtml } from "./verify_email";
export { getChangeEmailHtml } from "./change_email";
export { getSignInCodeHtml } from "./sign_in_code";
export { getUnconfirmedAccountHtml } from "./unconfirmed_account";
export { brandUrl, LOGO_CID, logoAttachment } from "./brand";
export { getEventChangesHtml, type EventChange } from "./event_changes";
export { getCalendarInviteHtml } from "./calendar_invite";

export function smtpTransportOptions(smtp: typeof config.smtp) {
  return {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    requireTLS: smtp.port !== 465,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 5_000,
  };
}

const transporter = config.smtp.host
  ? nodemailer.createTransport(smtpTransportOptions(config.smtp))
  : null;

let emailAvailable = false;

/** Check SMTP once before the API starts serving requests. */
export async function initializeEmailCapability() {
  if (!transporter) return false;
  try {
    await transporter.verify();
    emailAvailable = true;
    logger.info("email.smtp_available");
  } catch (error) {
    logger.warn("email.smtp_unavailable", { error });
  }
  return emailAvailable;
}

/** Instant startup snapshot for public capability responses. */
export function canSendEmail() {
  return emailAvailable;
}

const sending = new Set<Promise<void>>();

/** Resolves when every message handed over so far was accepted or refused. */
export async function emailsSettled() {
  await Promise.allSettled(sending);
}

export function sendEmail(to: string, subject: string, html: string) {
  const send = deliver(to, subject, html);
  sending.add(send);
  const done = () => { sending.delete(send); };
  send.then(done, done);
  return send;
}

async function deliver(to: string, subject: string, html: string) {
  if (!transporter) throw new Error("SMTP is not configured");
  if (isFederatedAddress(to)) {
    // No mailbox exists there, so there is nothing to deliver or to retry.
    logger.warn("email.reserved_recipient_skipped");
    return;
  }
  try {
    const info = await transporter.sendMail({
      // Every template carries the mark, so every message carries the file it
      // points at. Attaching it beats hosting it: a self-hosted server with no
      // public domain still shows a logo, and no client has to be persuaded to
      // load a remote image first.
      attachments: logoAttachment(),
      from: config.smtp.from,
      to,
      subject,
      html,
    });
    logger.info("email.sent", { messageId: info.messageId });
  } catch (error) {
    logger.error("email.send_failed", { error });
    throw error;
  }
}
