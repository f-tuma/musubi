import { isDeepStrictEqual } from "node:util";

/** Names whose string values address, order or time a record, or come from a
 * fixed list. A string under any other name is content and never survives. */
const KEPT_NAMES = new Set([
  "id", "ids", "uid", "etag", "href", "action", "kind", "scope", "provider", "status", "role", "scheme",
  "start", "end", "due", "date", "dateTime", "startLocal", "endLocal", "timeZone", "recurrence", "color",
  "planKind", "component", "serializer", "accessRole", "mode", "eventType", "availability", "privacy", "ownResponse",
  "relatedTo", "calendars", "type", "showAs", "sensitivity", "transparency", "visibility", "contentType", "importance", "method", "relativeTo", "trigger", "timeMeaning",
]);
const KEPT_ENDINGS = /(?:ID|IDs|Id|Ids|Uid|UID|UId|Etag|ETag|Hash|At|Revision|Version|Epoch|Generation|DateTime|TimeZone|Status)$/;
/** Host records about the connection. They describe no event or task. */
const VERBATIM = new Set(["link", "operationCapture"]);
const ABSENT = new Set(["description", "location", "url", "notes"]);
const OCCURRENCE_KINDS = new Set(["instant", "floating", "date"]);
const EMPTY_LISTS = new Set(["attendees", "guests", "conferenceURLs"]);

const kept = (name: string) => KEPT_NAMES.has(name) || KEPT_ENDINGS.test(name);

function redact(value: unknown, name: string): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return ABSENT.has(name) ? null : kept(name) ? value : "";
  if (EMPTY_LISTS.has(name) && value) return [];
  if (Array.isArray(value)) return value.map(item => redact(item, name));
  if (!value || typeof value !== "object") return value;
  // A person. The prepared organizer change has the same name and a request.
  if (name === "organizer" && !("request" in value)) return null;
  const occurrence = "kind" in value && OCCURRENCE_KINDS.has(String(value.kind));
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => item === undefined ? []
    : [[key, VERBATIM.has(key) || occurrence && key === "value" ? item : redact(item, key)]]));
}

/** The record without title, notes, place and people. Ids, addresses,
 * versions, times and states stay, so two redacted records are equal exactly
 * when everything but their text is. Redacting twice changes nothing. */
export function withoutContent<T>(value: T): T {
  return redact(value, "") as T;
}

type TaskProjectionRecord = { version: 1; projection: Record<string, unknown>; patch: Record<string, unknown>; baseline: Record<string, unknown> | null };

/** A saved task write without its text. The patch is what separates the
 * redacted target from the redacted baseline, as the decoder requires. */
export function taskProjectionWithoutContent<T extends TaskProjectionRecord>(saved: T, target = withoutContent(saved.projection)): T {
  const baseline = withoutContent(saved.baseline);
  return { ...saved, projection: target, baseline, patch: baseline === null ? target
    : Object.fromEntries(Object.entries(target).filter(([key, value]) => !isDeepStrictEqual(value, baseline[key]))) };
}
