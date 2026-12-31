import { config } from "@musubi/config";
import { BadRequestError, visibleParts, type Part, type SettingsPatch } from "@musubi/types";

/** Whether the operator lets this server do anything for the service. */
export function offers(part: Part): boolean {
  return config.api.services.includes(part);
}

/** What a collection of a connected account holds that this server still syncs. */
export function offersCollection(collection: { supportsEvents?: boolean; supportsTasks?: boolean }): boolean {
  return ((collection.supportsEvents ?? true) && offers("calendar")) || ((collection.supportsTasks ?? false) && offers("tasks"));
}

/** A hidden part sends no notifications, and neither does a service that is off. */
export function notifiesAbout(part: Part, hiddenParts: readonly string[] | null | undefined): boolean {
  return visibleParts(hiddenParts, config.api.services).includes(part);
}

/** Refuses to turn off the last part this server offers, on the web or on the phone. */
export function assertPartLeft({ hiddenPartsPhone, hiddenPartsWeb }: Pick<SettingsPatch, "hiddenPartsPhone" | "hiddenPartsWeb">) {
  for (const hidden of [hiddenPartsPhone, hiddenPartsWeb]) {
    if (hidden && config.api.services.every((part) => hidden.includes(part))) throw new BadRequestError("The last part cannot be turned off.");
  }
}
