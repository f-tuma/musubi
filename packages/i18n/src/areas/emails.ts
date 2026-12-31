// Generated from locales by `pnpm i18n`. Do not edit.
import source from "../../locales/en/emails.json";
import { area } from "../area";

export type EmailsTexts = {
  "eventChanges.cancelled": {};
  "eventChanges.moved": {};
  "eventChanges.several": {};
  "eventChanges.rowCancelled": {};
  "eventChanges.rowCancelledWas": { was: number | string };
  "eventChanges.rowMovedWas": { now: number | string; was: number | string };
  "eventChanges.intro": { name: number | string };
  "eventChanges.why": {};
  "eventChanges.subject": { count: number };
};

export const emails = area<EmailsTexts>("emails", source);
