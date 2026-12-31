/**
 * The parts of the app whose texts live in the catalogue: a file, or a folder
 * with everything under it. A slice adds its folder here when it is converted,
 * and `pnpm i18n:check` then refuses a text written in the code.
 */
export const CONVERTED = [
  "apps/api/src/notification_dispatch.ts",
  "apps/api/src/reminder_dispatch.ts",
  "apps/client/app/settings.tsx",
  "apps/client/components/frame",
  "apps/client/components/ui/Sheet.tsx",
  "apps/web/src/calendar/components/AvailabilitySection.tsx",
  "apps/web/src/calendar/components/settings",
  "packages/emails/src/event_changes.ts",
];
