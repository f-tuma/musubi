import { useEffect } from "react";
import { Event } from "@musubi/types";
import { AddEventModal } from "@/components/calendar/AddEventModal";
import EventDetailModal from "@/components/calendar/EventDetailModal";
import { applySeriesEdit } from "@/lib/seriesEdit";
import { useApi } from "@/services/api";
import { privateEditorRefresh } from "@/lib/eventEditorPrivacy";
import { liveEventDetail, isRetiredGoogleSnapshot } from "@/lib/liveEvent";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { addEvent, applyEventScope, eventChanges, updateEvent, useShownEvents } from "@/services/eventChanges";
import { useEventsStore } from "@/store/useEventsStore";
import {
  useEditComposerStore,
  useEventDetailStore,
} from "@/store/useEventDetailStore";

// THE event-detail modal and THE classic edit composer — mounted once in the
// tabs layout, driven by their stores. Screens open them via store writes
// (presentEventDetail / useEditComposerStore.getState().open), so opening a
// modal re-renders only this host, never the calendar/list underneath. RN
// modals stack by visibility order, so these float above CalendarDetailModal too.
export function GlobalEventModals() {
  const api = useApi();
  const { calendars } = useCalendarsStore();
  const { events, retiredGoogleEventIDs, retiredGoogleEventRevisions } = useEventsStore();
  const shown = useShownEvents();
  const detail = useEventDetailStore();
  const composer = useEditComposerStore();

  const privacyRefresh = (snapshot: Event | undefined) => privateEditorRefresh(snapshot,
    events.find(event => event.id === snapshot?.id), calendars,
    !!snapshot && isRetiredGoogleSnapshot(snapshot, retiredGoogleEventIDs, retiredGoogleEventRevisions));
  const { refreshPrivateSnapshots } = composer;
  const privatePrefilled = privacyRefresh(composer.prefilled);
  const privateMaster = privacyRefresh(composer.master);
  useEffect(() => {
    if (privatePrefilled || privateMaster) refreshPrivateSnapshots(privatePrefilled, privateMaster);
  }, [privatePrefilled, privateMaster, refreshPrivateSnapshots]);
  const liveDetail = liveEventDetail(shown, detail.event, retiredGoogleEventIDs, retiredGoogleEventRevisions);
  const detailObservationRevision = events.find(event => event.id === detail.event?.id)?.revision;

  const handleEdit = (event: Event) => {
    detail.close();
    useEditComposerStore.getState().open(event);
  };

  return (
    <>
      <AddEventModal
        visible={composer.visible}
        onClose={composer.close}
        onSave={(e, options) => addEvent(e, api, options)}
        onEdit={async (edited, options) => {
          // The composer was opened on one occurrence; which occurrences the
          // edit belongs to is the composer's last question, not its first.
          const saved = await applySeriesEdit({
            provider: calendars.find(calendar => calendar.id === (composer.master ?? composer.prefilled)?.originCalendarID)?.provider,
            applyEventScope: (event, request) => applyEventScope(event, request, api),
            addEvent: (event, reminder) => addEvent(event, api, reminder),
            edited,
            master: privacyRefresh(composer.master) ?? composer.master,
            occurrence: privacyRefresh(composer.prefilled) ?? composer.prefilled ?? edited,
            remind: (saved) => eventChanges.setReminder(saved, options.reminder, api),
            updateEvent: (event) => updateEvent(event, api, event.id === edited.id ? options : undefined),
          });
          if (saved !== false && composer.unsaved) eventChanges.forget(composer.unsaved.op);
          return saved;
        }}
        calendars={calendars}
        seriesMaster={shown.find(event => event.id === composer.master?.id && event.revision === composer.master?.revision)}
        event={composer.prefilled}
        unsaved={composer.unsaved}
        privacyEvent={privatePrefilled ?? composer.prefilled}
        sourceRemoved={!!composer.prefilled && isRetiredGoogleSnapshot(composer.prefilled, retiredGoogleEventIDs, retiredGoogleEventRevisions)}
      />
      <EventDetailModal
        visible={detail.visible && !!liveDetail}
        onClose={detail.close}
        onEdit={handleEdit}
        event={liveDetail}
        observationRevision={detailObservationRevision}
      />
    </>
  );
}
