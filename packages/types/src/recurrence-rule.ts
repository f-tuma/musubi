/** Reading a stored recurrence is generous: a rule line is found whatever the
 * case of its name, the order of its parts or empty parts in it, and folded
 * lines are joined first. Whether a rule can be expanded or edited is a
 * separate, strict question for the parser and the editors. */

/** The lines of stored recurrence text, folded lines joined (RFC 5545 3.1). */
export function recurrenceLines(text: string): string[] {
  return text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

/** The value of a rule line without its RRULE name: null for a line of
 * another property. ical.js writes an empty part as `=undefined`; it is read
 * as the empty part it was. */
export function recurrenceRuleValue(line: string): string | null {
  // A line with leading white space continues a folded line; it is no rule.
  if (/^[ \t]/.test(line)) return null;
  const value = line.trimEnd().replace(/^RRULE:/i, "");
  if (/[:\r\n]/.test(value) || !value.split(";").some(part => /^FREQ=/i.test(part.trim()))) return null;
  return withoutUndefinedParts(value.split(";").map(part => part.trim()).join(";"));
}

/** A recurrence line that is a rule (see recurrenceRuleValue). */
export function isRecurrenceRuleLine(line: string): boolean {
  return recurrenceRuleValue(line) !== null;
}

/** `RRULE:FREQ=DAILY;COUNT=4;=undefined` as ical.js serializes a trailing
 * empty part, back to `RRULE:FREQ=DAILY;COUNT=4;`. */
export function withoutUndefinedParts(text: string): string {
  return text.replace(/(^|[;:])=undefined(?=;|$)/gi, "$1");
}

/** Musubi once read a task's dates without a rule (RDATE) as no repetition,
 * so a task imported then has none stored while its calendar holds dates. A
 * read of the unchanged resource heals it once: the heal stores the dates, so
 * the stored state is no longer empty and this never holds again for it,
 * whatever a later read returns. */
export function unreadTaskDates(baseline: Record<string, unknown> | null | undefined, projection: Record<string, unknown> | undefined) {
  const read = projection?.recurrence;
  return !!baseline && baseline.recurrence === null && typeof read === "string" && !recurrenceLines(read).some(isRecurrenceRuleLine);
}
