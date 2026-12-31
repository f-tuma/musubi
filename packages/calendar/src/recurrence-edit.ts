import { eventContentPatch, EventSchema, type EventWriteRequest } from "@musubi/types";
import { wholeSeriesTimeEdit } from "./series-time-edit";
import { endSeriesBefore, excludeOccurrence, remainderRule,
} from "./recurrence";

export type EditScope = "occurrence" | "following" | "series";

/**
 * What the three scopes need from an event. Generic so each client keeps its own
 * event type through the call — this package stays free of the type package and
 * of any renderer.
 */
export type SeriesEditable = {
  end: Date;
  id: string;
  recurrence?: string | null;
  start: Date;
  revision?: number;
};

export type SeriesEdit<T> = {
  /** New events to add — a detached occurrence or the split-off series. */
  creates: T[];
  /** Existing events to write, in order. Run these before the creates. */
  updates: T[];
};

/** Attach the complete known write-set, including update-only scope operations.
 * This is not atomic execution: each later request still checks current rights.
 */
export function withSeriesEditIntent<T extends SeriesEditable>(writes: SeriesEdit<T>,
): SeriesEdit<T> {
  if (!writes.updates.length) return writes;
  if (writes.updates.some(event => (event as unknown as EventWriteRequest).timeEdit)) {
    if (writes.updates.length !== 1 || writes.creates.length)
      throw new Error("An atomic series time edit cannot be combined with other scope writes. No changes were saved.");
    return writes;
  }
  return {
    creates: writes.creates,
    updates: writes.updates.map((event, index) => index === 0 ? { ...event, scopeEdit: writes } : event,
    ),
  };
}

/**
 * The writes that apply one occurrence's edit at the chosen scope.
 *
 * `edited` is that occurrence as the user left it — new times from a drag, new
 * content from the form, or both. `occurrence` is where it stood before, which
 * is what the exclusion stamp and the whole-series shift are measured from.
 *
 * Kept as data rather than as calls so the caller decides how to run and how to
 * undo them, and so each scope can be checked without a server.
 */
function planSeriesEditWrites<T extends SeriesEditable>({
  edited,
  master,
  newId = () => crypto.randomUUID(),
  occurrence,
  scope,
}: {
  edited: T;
  master: T;
  /**
   * Id for an event a split creates. Defaults to `crypto.randomUUID`, which the
   * browser has; React Native brings its own generator.
   */
  newId?: () => string;
  occurrence: SeriesEditable;
  scope: EditScope;
}): SeriesEdit<T> {
  if (!master.recurrence || scope === "series") {
    // The series takes the new content, but only *shifts* by what this
    // occurrence moved: setting the master to the occurrence's own dates would
    // drag the whole series onto this one date.
    const startShift = edited.start.getTime() - occurrence.start.getTime();
    const endShift = edited.end.getTime() - occurrence.end.getTime();
    return {
      creates: [],
      updates: [
        {
          ...edited,
          revision: master.revision,
          contentPatch: undefined,
          end: new Date(master.end.getTime() + endShift),
          id: master.id,
          start: new Date(master.start.getTime() + startShift),
        },
      ],
    };
  }

  // Nothing precedes the first occurrence, so splitting there is the whole
  // series moving.
  if (
    scope === "following" &&
    occurrence.start.getTime() <= master.start.getTime()
  ) {
    return planSeriesEditWrites({
      edited,
      master,
      newId,
      occurrence,
      scope: "series",
    });
  }

  const detached = { ...edited, id: newId(),
    revision: undefined,
    contentPatch: undefined,
  };

  if (scope === "occurrence") {
    return {
      creates: [{ ...detached, recurrence: null }],
      updates: [
        {
          ...master,
          recurrence: excludeOccurrence(master.recurrence, occurrence.start),
        },
      ],
    };
  }

  return {
    creates: [
      {
        ...detached,
        // A rule the user rewrote in the form is taken at face value; an
        // untouched one is carried over with its remaining count. Compared
        // against the occurrence, which is the rule the form was seeded from —
        // the master's may already differ from what was on screen.
        recurrence:
          edited.recurrence && edited.recurrence !== occurrence.recurrence
            ? edited.recurrence
            : remainderRule(
                master.recurrence,
                master.start,
                occurrence.start),
      },
    ],
    updates: [
      {
        ...master,
        recurrence: endSeriesBefore(master.recurrence, occurrence.start),
      },
    ],
  };
}

/** Keep actual changed fields attached to the frozen master revision, never to
 * an occurrence's shifted coordinates or a later store snapshot. */
export function seriesEditWrites<T extends SeriesEditable>(
  input: Parameters<typeof planSeriesEditWrites<T>>[0],
): SeriesEdit<T> {
  const candidate = input.edited as unknown as EventWriteRequest;
  if (candidate.timeEdit) return {
    creates: [],
    updates: [wholeSeriesTimeEdit(EventSchema.parse(input.master), EventSchema.parse(input.occurrence), candidate, input.scope) as unknown as T],
  };
  const writes = planSeriesEditWrites(input);
  const master = EventSchema.safeParse(input.master);
  if (!master.success) return writes;
  // What the form or the drag began with; the master may know more by now.
  const knownCalendars = candidate.knownCalendars ?? EventSchema.parse(input.occurrence).calendars;
  return {
    ...writes,
    updates: writes.updates.map((update) => {
      const contentPatch = eventContentPatch(master.data, EventSchema.parse(update));
      const unchangedTime = !["start", "end", "isAllDay", "recurrence"].some(key => key in contentPatch);
      return {
        ...update,
        // A content-only whole-series edit returns the master's instants. Its
        // optimistic snapshot must also return the master's civil anchors.
        ...(unchangedTime && master.data.timeModel ? { timeModel: master.data.timeModel } : {}),
        revision: master.data.revision,
        contentPatch,
        knownCalendars,
      };
    }),
  };
}
