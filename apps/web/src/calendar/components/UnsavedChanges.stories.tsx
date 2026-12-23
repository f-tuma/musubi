import type { Op } from "@musubi/optimistic";
import type { Meta, StoryObj } from "@storybook/tanstack-react";
import { useRef } from "react";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import { eventDocument } from "../event-fields";
import { idleSnapshot, type ChangeSnapshot } from "../change-store";
import type { EventStore, FailedEvent } from "../event-store";
import { fixtureEvents } from "../fixtures";
import { UnsavedChanges } from "./UnsavedChanges";

const store = { dismiss: fn(), insist: fn(), recreated: fn(), resume: fn(), retry: fn() };
const [review, call, dinner] = fixtureEvents as [typeof fixtureEvents[0], typeof fixtureEvents[0], typeof fixtureEvents[0]];

function change(id: number, event: typeof review, op: Partial<Op>): FailedEvent {
  return {
    item: event,
    kind: "event",
    op: {
      acceptedRev: null, attempts: 1, baseRev: 1, entity: event.id, id, key: String(id), patch: { title: "Planning, part two" },
      reason: null, rebases: 0, since: 0, state: "refused", was: { title: event.title }, ...op,
    } as Op,
  };
}

function Example({ failed, waiting = [] }: { failed: FailedEvent[]; waiting?: Op[] }) {
  const returnFocus = useRef<HTMLElement>(null);
  const changes: ChangeSnapshot = {
    ...idleSnapshot,
    state: {
      documents: Object.fromEntries(failed.map(({ item: event }) => [event.id, eventDocument(event, 2)])),
      ops: [...failed.map(({ op }) => op), ...waiting],
      paused: false,
    },
  };
  return (
    <main className="h-dialog bg-canvas" ref={returnFocus} tabIndex={-1}>
      <UnsavedChanges changes={changes} failed={failed} onCreateEvent={async (event) => event} returnFocus={returnFocus}
        store={store as unknown as EventStore} timeFormat="24h" />
    </main>
  );
}

const refused = change(1, review, { reason: "You can no longer edit this calendar." });
const meta = {
  component: Example,
  parameters: { layout: "fullscreen" },
  title: "Calendar/UnsavedChanges",
} satisfies Meta<typeof Example>;
export default meta;
type Story = StoryObj<typeof meta>;

export const OneRefused: Story = { args: { failed: [refused] } };

export const WaitingForServer: Story = {
  args: { failed: [], waiting: [change(1, review, { state: "unanswered" }).op] },
  play: async () => {
    store.resume.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Try now" }));
    await expect(store.resume).toHaveBeenCalledOnce();
  },
};

export const Review: Story = {
  args: {
    failed: [
      refused,
      change(2, call, { patch: { location: "Room 2" }, state: "conflict", was: { location: "" } }),
      change(3, dinner, { state: "gone" }),
    ],
  },
  play: async () => {
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    await waitFor(() => expect(dialog).toBeVisible());
    store.insist.mockClear();
    await userEvent.click(within(dialog).getByRole("button", { name: /^Use mine/ }));
    await expect(store.insist).toHaveBeenCalledOnce();
  },
};
