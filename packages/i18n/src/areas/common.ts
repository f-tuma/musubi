// Generated from locales by `pnpm i18n`. Do not edit.
import source from "../../locales/en/common.json";
import { area } from "../area";

export type CommonTexts = {
  "cancel": {};
  "save": {};
  "retry": {};
  "tryAgain": {};
  "list.more": { before: number | string; next: number | string };
  "list.last": { before: number | string; next: number | string };
  "provider.musubi": {};
  "provider.caldav": {};
};

export const common = area<CommonTexts>("common", source);
