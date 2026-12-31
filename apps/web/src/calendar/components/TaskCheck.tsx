import type { TaskCircle } from "@musubi/calendar/tasks";
import { cn } from "~/lib/utils";

function Circle({ className, state }: { className?: string; state: TaskCircle }) {
  return (
    <svg
      aria-hidden="true"
      className={cn("size-6 flex-none stroke-border-strong", className)}
      data-task-circle={state}
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle className={cn(state === "done" && "fill-border-strong")} cx="12" cy="12" r="10.75" strokeWidth="2.5" />
      {state === "started" ? <path className="fill-border-strong" d="M5 12a7 7 0 0 0 14 0Z" stroke="none" /> : null}
      {state === "done" ? (
        <path className="stroke-primary-foreground" d="m7.75 12.25 2.9 2.9 5.6-5.9" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
      ) : null}
    </svg>
  );
}

/**
 * The circle of a task. It says only the state: empty waits, half full is
 * started, full is done. Which list the task is in is told by the list's shape.
 *
 * With `onToggle` it is a checkbox named by the task, and on a touch screen its
 * target is 44 px whatever its size. Without it the circle is decorative, so
 * the row around it has to say the state.
 */
export function TaskCheck({ className, disabled, onToggle, state, title }: {
  /** Size and placement; 24 px without it. */
  className?: string;
  state: TaskCircle;
} & ({ disabled?: boolean; onToggle: () => void; title: string } | { disabled?: undefined; onToggle?: undefined; title?: string })) {
  if (!onToggle) return <Circle className={className} state={state} />;
  return (
    <button
      aria-checked={state === "started" ? "mixed" : state === "done"}
      aria-label={title}
      className={cn(
        "relative block size-6 flex-none cursor-pointer rounded-full disabled:cursor-not-allowed disabled:opacity-60",
        "pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-control pointer-coarse:before:-translate-1/2",
        className,
      )}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      role="checkbox"
      type="button"
    >
      <Circle className="size-full" state={state} />
    </button>
  );
}
