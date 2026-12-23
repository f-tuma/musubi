import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "~/components/ui/dialog";
import { Inspector, InspectorContent, InspectorTrigger } from "~/components/ui/inspector";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";

type SurfaceProps = { open: boolean; onOpenChange: (open: boolean) => void; onAccept: () => void };

const surfaces: Record<string, (props: SurfaceProps) => ReactNode> = {
  dialog: ({ onAccept, ...root }) => (
    <Dialog {...root}>
      <DialogTrigger>Open</DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>Surface</DialogTitle>
        <button type="button" onClick={onAccept}>
          Accept
        </button>
      </DialogContent>
    </Dialog>
  ),
  inspector: ({ onAccept, ...root }) => (
    <Inspector
      {...root}
      onRequestClose={(after) => {
        root.onOpenChange(false);
        after();
      }}
    >
      <InspectorTrigger>Open</InspectorTrigger>
      <InspectorContent accessibleTitle="Surface">
        <button type="button" onClick={onAccept}>
          Accept
        </button>
      </InspectorContent>
    </Inspector>
  ),
  menu: ({ onAccept, ...root }) => (
    <Menu {...root}>
      <MenuTrigger>Open</MenuTrigger>
      <MenuContent label="Surface">
        <MenuItem onSelect={onAccept}>Accept</MenuItem>
      </MenuContent>
    </Menu>
  ),
  popover: ({ onAccept, ...root }) => (
    <Popover {...root}>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent>
        <button type="button" onClick={onAccept}>
          Accept
        </button>
      </PopoverContent>
    </Popover>
  ),
};

afterEach(cleanup);

describe("closing a surface over an open dialog", () => {
  it.each(Object.keys(surfaces))("returns focus from a %s to its trigger, not to the dialog", async (name) => {
    const Surface = surfaces[name]!;
    const user = userEvent.setup();
    function Stacked() {
      const [open, setOpen] = useState(false);
      const [pending, setPending] = useState(true);
      return (
        <Dialog open>
          <DialogContent aria-describedby={undefined} closeLabel="">
            <DialogTitle>Underneath</DialogTitle>
            {pending ? <p>Pending</p> : null}
            <Surface
              open={open}
              onOpenChange={setOpen}
              onAccept={() => {
                // Content that leaves the dialog underneath after the surface
                // did makes Radix park focus on the dialog's container.
                flushSync(() => setOpen(false));
                flushSync(() => setPending(false));
              }}
            />
          </DialogContent>
        </Dialog>
      );
    }
    render(<Stacked />);

    const trigger = screen.getByRole("button", { name: "Open" });
    await user.click(trigger);
    await user.click(await screen.findByText("Accept"));
    // Radix returns focus in a timer queued when the surface unmounts.
    await new Promise((resolve) => setTimeout(resolve));

    expect(screen.queryByText("Accept")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
