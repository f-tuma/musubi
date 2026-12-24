import { hasKnownEventTime, type EventScopeRequest, EventMutationError, EventSchema, type Event, type EventWriteRequest, type ReminderRule } from "@musubi/types";
import {
    eventScopeRequest,
    EditScope,
    seriesEditWrites,
    withSeriesEditIntent,
} from "@musubi/calendar";
import { isUnchanged } from "@musubi/calendar/event-fields";
import { uuidv7 } from "uuidv7";
import { chooseOption } from "@/lib/confirm";
import { reminderRules, setEventReminderRule } from "@/services/notifications";

/**
 * Ask which occurrences an edit belongs to, then run the writes it produces.
 *
 * Editing one occurrence of a series is three different edits wearing one
 * button, and the choice cannot be guessed from the gesture — the same reason
 * deleting one already asks. A plain event skips the question entirely.
 */
export async function applySeriesEdit({
    addEvent,
    provider,
    applyEventScope,
    edited,
    master,
    occurrence,
    remind,
    updateEvent,
}: {
    provider?: string | null;
    applyEventScope?: (event: Event, request: EventScopeRequest) => Promise<Event | undefined>;
    addEvent: (event: Event, options?: { reminder: ReminderRule }) => Promise<unknown>;
    edited: Event;
    /** The stored row, which carries the series' own anchor times. */
    master: Event | undefined;
    /** The occurrence as it was tapped, before the form touched it. */
    occurrence: Event;
    /** Sets the reminder that was chosen in the form, on what a scoped edit saved. */
    remind?: (saved: Event) => Promise<void>;
    updateEvent: (event: Event) => Promise<unknown>;
}): Promise<boolean | Event> {
    if (!master?.recurrence) {
        const source = master ?? occurrence;
        if (provider === "caldav" && hasKnownEventTime(source)) {
            if (isUnchanged(edited)) return onlyReminder(source, remind);
            if (!applyEventScope) throw new Error("Scope editing is unavailable. Refresh before saving.");
            const saved = await applyEventScope(source, eventScopeRequest(source, source, "series", edited, uuidv7));
            if (!saved) throw new EventMutationError("Saved locally. Refresh to load the edited event.", true);
            await remind?.(saved);
            return saved;
        }
        await updateEvent(edited);
        return true;
    }

    const scope = await new Promise<EditScope | undefined>((resolve) => {
        chooseOption(
            "Change recurring event",
            `Which events should take the changes to “${edited.title}”?`,
            [
                { label: "This event", onPress: () => resolve("occurrence") },
                {
                    label: "This and following events",
                    onPress: () => resolve("following"),
                },
                { label: "All events", onPress: () => resolve("series") },
            ],
            true,
            () => resolve(undefined),
        );
    });

    // Backing out of the question is not a decision to discard the edit.
    if (!scope) return false;

    if (hasKnownEventTime(master)) {
        if (scope === "series" && isUnchanged(edited)) return onlyReminder(master, remind);
        if (!applyEventScope) throw new Error("Scope editing is unavailable. Refresh before saving.");
        const saved = await applyEventScope(master, eventScopeRequest(master, occurrence, scope, edited, uuidv7, true));
        if (!saved) throw new EventMutationError("Saved locally. Refresh to load the edited occurrence before setting its reminder.", true);
        if (saved.id !== master.id && saved.id !== occurrence.id) {
            const override = reminderRules()?.events[master.id];
            if (override) await setEventReminderRule(saved, override);
        }
        await remind?.(saved);
        return saved;
    }
    const { creates, updates } = withSeriesEditIntent(
        seriesEditWrites({
            edited,
            master,
            // React Native has no crypto.randomUUID; the app's own generator also keeps
            // ids sortable by creation time.
            newId: uuidv7,
            occurrence,
            scope,
        }),
    );

    if ((edited as EventWriteRequest).timeEdit) {
        return EventSchema.parse(await updateEvent(updates[0]));
    }

    // A split gives the occurrence a new id, so an OVERRIDE on the series does
    // not follow by itself — the series keeps it and the detached event
    // silently falls back to whatever its calendar says. Inherited rules need
    // no copying: the new event is in the same calendars.
    const override = reminderRules()?.events[master.id];
    // Sequential: the update carries the exclusion that keeps the created event
    // from briefly showing twice.
    for (const update of updates) {
        await updateEvent(update);
    }
    try {
        for (const create of creates) {
            await addEvent(create, override && { reminder: override });
        }
    } catch (error) {
        throw new EventMutationError(
            "Part of this recurring edit was saved. Later delivery was not confirmed. Your draft was kept; refresh and reconcile before retrying.",
            true,
            error instanceof EventMutationError ? error.current : undefined,
        );
    }

    return true;
}

/** The event itself stays as it is, so the server is not asked to save it. */
async function onlyReminder(event: Event, remind?: (saved: Event) => Promise<void>): Promise<Event> {
    await remind?.(event);
    return event;
}
