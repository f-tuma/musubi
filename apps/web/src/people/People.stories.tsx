import {
  DEMO_NOW, DEMO_TIME_ZONE, demoState, emptyState, hardState, manyState, memorySource, readOnlyState, refusedState,
} from "@musubi/people/demo";
import type { PeopleState } from "@musubi/people";
import { usePeopleSpace, type PeopleSpace } from "@musubi/people/react";
import type { Meta, StoryObj } from "@storybook/tanstack-react";
import { Plus, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { screen } from "storybook/test";
import { Button } from "~/components/ui/button";
import { PeopleSearch } from "./PeopleSearch";
import { PeopleSidebar } from "./PeopleSidebar";
import { PeopleView } from "./PeopleView";

type PeopleStoryProps = {
  /** What the accounts hold. */
  data: () => PeopleState;
  /** The change every account refuses, as when it cannot store a member. */
  refuses?: Parameters<typeof memorySource>[1];
  /** Brings the space to the moment the story shows. */
  start?: (space: PeopleSpace) => void;
  search?: boolean;
};

/** People in a plain copy of the frame: the column, the plane and the title row. */
function PeopleStory({ data, refuses, search = false, start }: PeopleStoryProps) {
  const [source] = useState(() => memorySource(data(), refuses));
  const space = usePeopleSpace(source, { language: "en", sortLanguage: "cs", timeZone: DEMO_TIME_ZONE, hour12: false, now: DEMO_NOW });
  const [searchButton, setSearchButton] = useState<HTMLButtonElement | null>(null);
  const [isSearching, setIsSearching] = useState(search);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start?.(space);
  });
  const nothing = () => undefined;

  return (
    <div className="flex h-dvh bg-background">
      <aside className="flex w-64 flex-none flex-col gap-5 overflow-y-auto p-4 max-md:hidden">
        <Button disabled={space.writableBooks.length === 0} onClick={() => space.startNew()}><Plus aria-hidden="true" />{space.words.t("form.new")}</Button>
        <PeopleSidebar space={space} />
      </aside>
      <main className="min-w-0 flex-1 bg-panel md:rounded-l-surface">
        <PeopleView
          header={
            <div className="flex items-center justify-between gap-3 px-3 pb-3">
              <h1 className="min-w-0 truncate font-display text-28 font-bold text-foreground">{space.heading}</h1>
              <Button aria-label={space.words.t("search.label")} ref={setSearchButton} size="icon" variant="ghost" onClick={() => setIsSearching(true)}><Search aria-hidden="true" /></Button>
            </div>
          }
          space={space}
          onConnect={nothing}
          onMeetingOpen={nothing}
          onSignIn={nothing}
        />
      </main>
      <PeopleSearch open={isSearching} returnFocus={searchButton} space={space} onMeetingOpen={nothing} onOpenChange={setIsSearching} />
    </div>
  );
}

const meta = {
  args: { data: () => demoState },
  component: PeopleStory,
  parameters: { layout: "fullscreen" },
  title: "People/Space",
} satisfies Meta<typeof PeopleStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Everybody: Story = {};
export const NewPerson: Story = { args: { start: space => space.startNew() } };
export const Edit: Story = {
  play: async ({ canvas, userEvent }) => userEvent.click(await canvas.findByRole("button", { name: "Edit" })),
};
export const Plan: Story = { args: { start: space => space.startPlan("google-petr") } };
export const HereTwice: Story = { args: { start: space => space.show({ kind: "pairs" }) } };
/** Just after a join, with the way back. */
export const Joined: Story = {
  ...HereTwice,
  play: async ({ canvas, userEvent }) => userEvent.click(await canvas.findByRole("button", { name: "Join" })),
};
export const Group: Story = { args: { start: space => space.show({ kind: "group", id: "family" }) } };
export const Searching: Story = {
  args: { search: true },
  play: async ({ userEvent }) => userEvent.type(await screen.findByRole("searchbox"), "jana"),
};

/** Changes are taken by the phone and not by the account. */
export const Refused: Story = { args: { data: () => refusedState } };
export const Offline: Story = { args: { data: () => ({ ...demoState, offline: { since: DEMO_NOW - 3_600_000, waiting: 2 } }) } };
export const SignInAgain: Story = {
  args: { data: () => ({ ...demoState, books: demoState.books.map(book => (book.id === "google" ? { ...book, needsSignIn: true } : book)) }) },
};
export const ReadOnly: Story = { args: { data: () => readOnlyState } };
export const NobodyYet: Story = { args: { data: () => ({ ...emptyState, books: demoState.books }) } };
export const NotConnected: Story = { args: { data: () => emptyState } };

/** Long names, no name, ten numbers, names in other scripts. */
export const HardData: Story = { args: { data: () => hardState, start: space => space.select("icloud-long") } };
export const TenNumbers: Story = { args: { data: () => hardState, start: space => space.select("google-ten") } };
/** The rows are those of Everybody, so axe has nothing new to read in five thousand of them. */
export const FiveThousand: Story = { args: { data: () => manyState() }, parameters: { a11y: { test: "off" } } };
