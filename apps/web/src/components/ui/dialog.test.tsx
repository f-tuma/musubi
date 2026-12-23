import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { describe, expect, it } from "vitest";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";

function DialogHarness() {
  const [open, setOpen] = useState(false);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button type="button">Open editor</button>
      </DialogTrigger>
      <DialogContent closeLabel="Close event editor" size="form">
        <DialogHeader>
          <DialogTitle>Edit event</DialogTitle>
          <DialogDescription>Choose the calendar and time for this event.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <label htmlFor="dialog-title">Title</label>
          <input id="dialog-title" />
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

describe("Dialog", () => {
  it("names a dialog, closes it with Escape and returns focus", async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);

    const trigger = screen.getByRole("button", { name: "Open editor" });
    await user.click(trigger);

    const dialog = screen.getByRole("dialog", {
      name: "Edit event",
      description: "Choose the calendar and time for this event.",
    });
    expect(dialog).not.toBeNull();
    expect(document.activeElement).not.toBe(trigger);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("closes from its named close button", async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);

    await user.click(screen.getByRole("button", { name: "Open editor" }));
    await user.click(screen.getByRole("button", { name: "Close event editor" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("honours initial focus and returns focus to a gesture's target", async () => {
    const user = userEvent.setup();
    function Gesture() {
      const [open, setOpen] = useState(false);
      const origin = useRef<HTMLButtonElement>(null);
      const field = useRef<HTMLInputElement>(null);
      return (
        <>
          <button ref={origin} type="button">
            Event on Tuesday
          </button>
          <button type="button" onClick={() => setOpen(true)}>
            Open from shortcut
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent aria-describedby={undefined} initialFocus={field} returnFocus={origin}>
              <DialogHeader>
                <DialogTitle>Rename</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <button type="button">First</button>
                <input aria-label="Name" ref={field} />
              </DialogBody>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<Gesture />);

    await user.click(screen.getByRole("button", { name: "Open from shortcut" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name" })));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Event on Tuesday" }));
  });

  it("leaves focus in the dialog that replaced it", async () => {
    const user = userEvent.setup();
    let returned = 0;
    const closed: boolean[] = [];
    function Replaced() {
      const [step, setStep] = useState<"none" | "details" | "editor">("none");
      const origin = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={origin} type="button" onFocus={() => returned++} onClick={() => setStep("details")}>
            Open details
          </button>
          <Dialog open={step === "details"} onOpenChange={() => setStep("none")}>
            <DialogContent
              aria-describedby={undefined}
              onCloseAutoFocus={(event) => closed.push(event.defaultPrevented)}
              returnFocus={origin}
            >
              <DialogTitle>Details</DialogTitle>
              <button type="button" onClick={() => setStep("editor")}>
                Edit
              </button>
            </DialogContent>
          </Dialog>
          <Dialog open={step === "editor"} onOpenChange={() => setStep("none")}>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Editor</DialogTitle>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<Replaced />);

    await user.click(screen.getByRole("button", { name: "Open details" }));
    returned = 0;
    await user.click(screen.getByRole("button", { name: "Edit" }));
    // Radix returns focus in a timer queued when the old surface unmounts.
    await new Promise((resolve) => setTimeout(resolve));

    expect(returned).toBe(0);
    // The caller still learns of the close, and that the focus is taken.
    expect(closed).toEqual([true]);
    expect(screen.getByRole("dialog", { name: "Editor" }).contains(document.activeElement)).toBe(true);
  });

  it("returns focus into the dialog underneath when the control that opened it is gone", async () => {
    const user = userEvent.setup();
    function Stacked() {
      const [step, setStep] = useState<"idle" | "confirming" | "done">("idle");
      const [reviewable, setReviewable] = useState(true);
      const refresh = useRef<HTMLButtonElement>(null);
      return (
        <>
          <Dialog open>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Delivery</DialogTitle>
              {reviewable ? (
                <button type="button" onClick={() => setStep("confirming")}>
                  Review
                </button>
              ) : null}
              <button ref={refresh} type="button">
                Refresh
              </button>
            </DialogContent>
          </Dialog>
          {step === "confirming" ? (
            <Dialog open>
              <DialogContent aria-describedby={undefined} returnFocus={refresh}>
                <DialogTitle>Confirm</DialogTitle>
                <button
                  type="button"
                  onClick={() => {
                    // Content that leaves the dialog underneath after the
                    // confirmation did makes Radix park focus on its container.
                    flushSync(() => setStep("done"));
                    flushSync(() => setReviewable(false));
                  }}
                >
                  Accept
                </button>
              </DialogContent>
            </Dialog>
          ) : null}
        </>
      );
    }
    render(<Stacked />);

    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(screen.getByRole("button", { name: "Accept" }));
    // Radix returns focus in a timer queued when the old surface unmounts.
    await new Promise((resolve) => setTimeout(resolve));

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refresh" }));
  });
});
