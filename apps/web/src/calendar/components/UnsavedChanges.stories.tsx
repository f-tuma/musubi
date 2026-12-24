import type { Op } from "@musubi/optimistic";
import type { Meta, StoryObj } from "@storybook/tanstack-react";
import { useRef } from "react";
import { expect, fn, screen, userEvent, within } from "storybook/test";
import type { UnsavedEntry } from "../use-unsaved-changes";
import { UnsavedChanges } from "./UnsavedChanges";
import { settled } from "~/tests/settled";

const onResume = fn();
const insist = fn();

function change(id: string, state: Op["state"], entry: Pick<UnsavedEntry, "fields" | "kind" | "title">, reason: string | null = null, patch: Op["patch"] = {}): UnsavedEntry {
  const op: Op = {
    acceptedRev: null, attempts: 1, baseRev: 1, creates: false, entity: id, id, key: id, patch,
    failures: 0, madeBy: "1", notBefore: 0, reason, rebases: 0, replaced: [], restsFrom: 0, retryAt: 0, signalled: false, since: 0, state, was: {},
  };
  return { createAgain: async () => undefined, dismiss: fn(), errorText: () => "Try again.", insist, key: id, op, retry: fn(), ...entry };
}

function Example({ entries, problem, waiting = [] }: { entries: UnsavedEntry[]; problem?: string; waiting?: Op[] }) {
  const returnFocus = useRef<HTMLElement>(null);
  return (
    <main className="h-dialog bg-canvas" ref={returnFocus} tabIndex={-1}>
      <UnsavedChanges entries={entries} onResume={onResume} problem={problem} returnFocus={returnFocus} states={[{ documents: {}, ops: waiting, paused: false, reconnectedAt: null }]} />
    </main>
  );
}

const review = { fields: [{ label: "Title", mine: "Planning, part two", name: "title" }], kind: "event", title: "Product review" } as const;
const refused = change("1", "refused", review, "You can no longer edit this calendar.");
const meta = {
  component: Example,
  parameters: { layout: "fullscreen" },
  title: "Calendar/UnsavedChanges",
} satisfies Meta<typeof Example>;
export default meta;
type Story = StoryObj<typeof meta>;

export const OneRefused: Story = { args: { entries: [refused] } };

export const WaitingForServer: Story = {
  args: { entries: [], waiting: [change("1", "unanswered", review).op] },
  play: async () => {
    onResume.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Try now" }));
    await expect(onResume).toHaveBeenCalledOnce();
  },
};

export const RefreshFailed: Story = {
  args: { entries: [], problem: "The calendar could not be refreshed.", waiting: [change("1", "unanswered", review).op] },
  play: async () => {
    const notice = within(screen.getByRole("region", { name: "Notice" }));
    expect(await settled(await notice.findByText("The calendar could not be refreshed. 1 change not saved yet."))).toBeVisible();
    onResume.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await expect(onResume).toHaveBeenCalledOnce();
  },
};

export const Review: Story = {
  args: {
    entries: [
      refused,
      change("2", "conflict", { fields: [{ label: "Status", mine: "Completed", name: "progress", theirs: "In progress" }], kind: "task", title: "Release checklist" }),
      change("3", "gone", { fields: [{ label: "Location", mine: "Room 2", name: "location" }], kind: "event", title: "Client call" }),
      change("4", "refused", { fields: [], kind: "event", title: "Old standup" }, "You can no longer edit this calendar.", null),
    ],
  },
  play: async () => {
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    expect(await settled(dialog)).toBeVisible();
    insist.mockClear();
    await userEvent.click(within(dialog).getByRole("button", { name: /^Use mine/ }));
    await expect(insist).toHaveBeenCalledOnce();
    await expect(within(dialog).getByRole("heading", { name: "Delete “Old standup”" })).toBeVisible();
    await expect(within(dialog).getByRole("button", { name: "Delete again: Old standup" })).toBeVisible();
  },
};
