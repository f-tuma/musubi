import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";

function Example() {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button">Open details</button>
      </PopoverTrigger>
      <PopoverContent aria-label="Details" role="dialog">
        Layer content
      </PopoverContent>
    </Popover>
  );
}

describe("Popover", () => {
  it("portals the shared surface and returns focus after Escape", async () => {
    const user = userEvent.setup();
    render(<Example />);

    const trigger = screen.getByRole("button", { name: "Open details" });
    await user.click(trigger);

    const content = screen.getByRole("dialog", { name: "Details" });
    expect(content.closest("[data-radix-popper-content-wrapper]")?.parentElement).toBe(document.body);
    expect(content.getAttribute("data-mobile-surface")).toBe("sheet");
    expect(content.getAttribute("data-ui")).toBe("popover-content");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("leaves focus in the dialog that replaced it", async () => {
    const user = userEvent.setup();
    let returned = 0;
    const closed: boolean[] = [];
    function Replaced() {
      const [step, setStep] = useState<"none" | "details" | "editor">("none");
      return (
        <>
          <Popover open={step === "details"} onOpenChange={(open) => setStep(open ? "details" : "none")}>
            <PopoverTrigger onFocus={() => returned++}>Open details</PopoverTrigger>
            <PopoverContent onCloseAutoFocus={(event) => closed.push(event.defaultPrevented)}>
              <button type="button" onClick={() => setStep("editor")}>
                Edit
              </button>
            </PopoverContent>
          </Popover>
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
    expect(closed).toEqual([true]);
    expect(screen.getByRole("dialog", { name: "Editor" }).contains(document.activeElement)).toBe(true);
  });

  it("returns focus to a trigger inside an open dialog", async () => {
    const user = userEvent.setup();
    render(
      <Dialog open>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Editor</DialogTitle>
          <Example />
        </DialogContent>
      </Dialog>,
    );

    const trigger = screen.getByRole("button", { name: "Open details" });
    await user.click(trigger);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Details" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
