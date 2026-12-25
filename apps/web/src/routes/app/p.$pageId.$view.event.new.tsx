import { DateFormatContext } from "~/components/ui/date-picker";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { type RefObject, useRef } from "react";
import { eventCalendarOffered } from "@musubi/calendar";
import { DEFAULT_CALENDAR_COLOR, type Calendar } from "@musubi/types";
import { useSessionUser } from "~/auth/use-session-user";
import { EventEditorForm } from "~/calendar/components/EventEditorForm";
import { returnFocusToEvent } from "~/calendar/event-focus";
import { toDateKey } from "~/calendar/date-key";
import {
  applyEventEditorSearch,
  eventEditorSearchSchema,
} from "~/calendar/event-editor-search";
import {
  createEventFromForm,
  defaultEventFormValues,
  type EventFormValues,
} from "~/calendar/event-form";
import { useEventMutations } from "~/calendar/event-mutations";
import { getEventMutationError } from "~/calendar/event-permissions";
import { useWorkspaceQueries } from "~/calendar/workspace-queries";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Empty } from "~/components/ui/empty";

export const Route = createFileRoute("/app/p/$pageId/$view/event/new")({
  validateSearch: eventEditorSearchSchema,
  beforeLoad: ({ search, params }) => {
    if (!search.createID) throw redirect({
      to: "/app/p/$pageId/$view/event/new", params,
      search: { ...search, createID: crypto.randomUUID() }, replace: true,
    });
  },
  component: NewEventRoute,
});

function NewEventRoute() {
  const { pageId, view } = Route.useParams();
  // The caret belongs in the title: whoever pressed "More options" was already
  // typing there.
  const titleRef = useRef<HTMLInputElement>(null);
  const createdIdRef = useRef<string>(undefined);
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  // Same account resolution as the workspace: a snapshot read offline has to
  // look under the right namespace.
  const { user } = useSessionUser();
  const userId = user?.id ?? "anonymous";
  const date = search.date ?? toDateKey(new Date());
  const workspace = useWorkspaceQueries(date, userId, search.view);
  const eventMutations = useEventMutations(userId);

  const calendars = workspace.mergedCalendars.filter(eventCalendarOffered);
  // The calendar this sits on top of is the calendar to go back to, so leaving
  // is a navigation to the parent rather than a history step of unknown depth.
  const back = () =>
    void navigate({
      params: { pageId, view },
      search: { date: search.returnDate ?? date, taskLayout: search.taskLayout },
      to: "/app/p/$pageId/$view",
    });

  const loading =
    workspace.calendars.isPending || workspace.settings.isPending;

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) back();
      }}
      open
    >
     <DialogContent aria-describedby={undefined} closeLabel="Close event editor" initialFocus={titleRef} onCloseAutoFocus={event => {
        if (event.defaultPrevented) return;
        event.preventDefault();
        returnFocusToEvent(createdIdRef.current, date);
      }} size="wide" tall>
      <DialogHeader>
        <DialogTitle>New event</DialogTitle>
      </DialogHeader>
      {loading ? (
        <DialogBody><Empty title="Preparing the editor…" /></DialogBody>
      ) : calendars.length === 0 ? (
        <DialogBody><Empty
          description="You need edit access to a calendar to create events."
          title="No calendar you can write to"
        /></DialogBody>
      ) : (
        <NewEventForm
          back={back}
          calendars={calendars}
          createdIdRef={createdIdRef}
          date={date}
          eventMutations={eventMutations}
          search={search}
          settings={workspace.settings.data}
          titleRef={titleRef}
          user={user}
        />
      )}
     </DialogContent>
    </Dialog>
  );
}

type NewEventFormProps = {
  back: () => void;
  calendars: Calendar[];
  createdIdRef: RefObject<string | undefined>;
  date: string;
  eventMutations: ReturnType<typeof useEventMutations>;
  search: ReturnType<typeof Route.useSearch>;
  settings: ReturnType<typeof useWorkspaceQueries>["settings"]["data"];
  titleRef: RefObject<HTMLInputElement | null>;
  user: ReturnType<typeof useSessionUser>["user"];
};

function NewEventForm({
  back,
  calendars,
  createdIdRef,
  date,
  eventMutations,
  search,
  settings,
  titleRef,
  user,
}: NewEventFormProps) {
  const fallback =
    calendars.find((calendar) => calendar.isDefault) ?? calendars[0]!;
  const home =
    calendars.find((calendar) => calendar.id === search.calendarId) ?? fallback;
  const base = defaultEventFormValues(home.id, date, search.startTime, {
    endDate: search.endDate,
    endTime: search.endTime,
    isAllDay: search.allDay,
  });
  const initialValues = applyEventEditorSearch(base, search);

  async function handleSubmit(values: EventFormValues) {
    const calendar = calendars.find((item) => item.id === values.calendarId);
    const created = await eventMutations.createEvent(
      createEventFromForm(
        values,
        { email: user?.email ?? "", userId: user?.id ?? "anonymous" },
        calendar?.color ?? DEFAULT_CALENDAR_COLOR,
      ),
    );
    createdIdRef.current = created.id;
    back();
  }

  return (
    <DateFormatContext.Provider value={settings?.dateFormat ?? "dmy"}><EventEditorForm
      calendars={calendars}
      localAccountName={user?.name || user?.email}
      initialValues={initialValues}
      layout="page"
      onCancel={back}
      onError={(error, values) =>
        getEventMutationError(
          error,
          "create",
          calendars.find((calendar) => calendar.id === values.calendarId),
        )
      }
      onSubmit={handleSubmit}
      submitLabel="Create"
      timeFormat={settings?.timeFormat ?? "24h"}
      titleRef={titleRef}
      weekStartsOn={settings?.weekStartsOn ?? "monday"}
    /></DateFormatContext.Provider>
  );
}
