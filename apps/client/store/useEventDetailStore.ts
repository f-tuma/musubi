import type { Op } from "@musubi/optimistic";
import { snapshotEvent, type Event } from "@musubi/types";
import { create } from "zustand";
import { withOccurrenceTime } from "@/lib/liveEvent";
import { useEventsStore } from "./useEventsStore";

// Event-detail modal state, OUT of MainTab's useState on purpose: opening the
// detail from the (heavy) calendar must not re-render the whole tab — only the
// host component that renders the modal subscribes to this store. Writers use
// useEventDetailStore.getState() so they don't subscribe either.
type EventDetailStore = {
    event: Event | null;
    visible: boolean;
    open: (event: Event) => void;
    close: () => void;
};

export const useEventDetailStore = create<EventDetailStore>((set) => ({
    event: null,
    visible: false,
    open: (event) => set({ event, visible: true }),
    close: () => set({ visible: false }), // keep `event` so the close animation has content
}));

// Shared open path: resolve a tapped occurrence to its series master (synthetic
// ids look like "<originalId>_<timestamp>") but keep the tapped occurrence's
// times for display — edit/delete then target the full series. Used by every
// screen that shows events (home, agenda, calendar detail).
export function presentEventDetail(events: Event[], event: Event) {
    const original =
        events.find((e) => e.id === event.id) ??
        events.find((e) => e.id === event.id?.replace(/_\d+$/, ""));
    useEventDetailStore
        .getState()
        .open(
            original && original.id !== event.id
                ? withOccurrenceTime(original, event)
                : event,
        );
}

/** One value that is not saved, as text; `theirs` is what the server has instead. */
export type UnsavedField = Readonly<{ label: string; mine: string; name: string; theirs?: string }>;

/** A refused change whose values an editor opens with, for the person to save anew. */
export type Unsaved = Readonly<{ fields: readonly UnsavedField[]; op: Op }>;

// The classic edit composer (AddEventModal, non-docked), same treatment: global
// state + one host, so opening "Edit" doesn't re-render the screen underneath.
type EditComposerStore = {
    refreshPrivateSnapshots: (prefilled?: Event, master?: Event) => void;
    prefilled: Event | undefined;
    master: Event | undefined;
    visible: boolean;
    unsaved: Unsaved | undefined;
    open: (event?: Event, unsaved?: Unsaved) => void;
    close: () => void;
};

export const useEditComposerStore = create<EditComposerStore>((set) => ({
    refreshPrivateSnapshots: (prefilled, master) => set(state => ({ prefilled: prefilled ?? state.prefilled, master: master ?? state.master })),
    prefilled: undefined,
    master: undefined,
    visible: false,
    unsaved: undefined,
    open: (event, unsaved) =>
        set({
            prefilled: event && snapshotEvent(event),
            master: (() => {
                const master =
                    event &&
                    useEventsStore
                        .getState()
                        .events.find((e) => e.id === (event.seriesID ?? event.id));
                return master && snapshotEvent(master);
            })(),
            unsaved,
            visible: true,
        }),
    close: () => set({ visible: false }),
}));

// The task editor that is opened with a refused change; its host is in the tabs layout.
type UnsavedTaskStore = {
    unsaved: Unsaved | undefined;
    open: (unsaved: Unsaved) => void;
    close: () => void;
};

export const useUnsavedTaskStore = create<UnsavedTaskStore>((set) => ({
    unsaved: undefined,
    open: (unsaved) => set({ unsaved }),
    close: () => set({ unsaved: undefined }),
}));

/** Account/server changes must not reopen a previous account's modal snapshot. */
export function resetEventModalSnapshots() {
    useEventDetailStore.setState({ event: null, visible: false });
    useEditComposerStore.setState({ prefilled: undefined, master: undefined, unsaved: undefined, visible: false });
    useUnsavedTaskStore.setState({ unsaved: undefined });
}
