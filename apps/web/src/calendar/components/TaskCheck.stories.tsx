import type { TaskCircle } from "@musubi/calendar/tasks";
import type { Meta, StoryObj } from "@storybook/tanstack-react";
import { DESKTOP_MODES } from "../../../.storybook/modes";
import { TaskCheck } from "./TaskCheck";

const states: readonly TaskCircle[] = ["waiting", "started", "done"];

const meta = {
  args: { state: "waiting" },
  component: TaskCheck,
  tags: ["autodocs"],
  title: "Tasks/Task circle",
} satisfies Meta<typeof TaskCheck>;
export default meta;
type Story = StoryObj<typeof meta>;

/** In a list with its checkbox behaviour, and in an event block without it. */
export const States: Story = {
  parameters: { chromatic: { modes: DESKTOP_MODES } },
  render: () => (
    <div className="grid w-fit gap-4 rounded-row bg-panel p-4">
      <div className="flex gap-4">{states.map((state) => <TaskCheck key={state} onToggle={() => undefined} state={state} title={`Task ${state}`} />)}</div>
      <div className="flex gap-4">{states.map((state) => <TaskCheck className="size-3.5" key={state} state={state} />)}</div>
    </div>
  ),
};
