import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";

function Example({ onChoose }: { onChoose: (value: string) => void }) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <button type="button">Open page actions</button>
      </MenuTrigger>
      <MenuContent label="Page actions">
        <MenuItem onSelect={() => onChoose("duplicate")}>
          Duplicate page
        </MenuItem>
        <MenuItem onSelect={() => onChoose("default")}>Set as default</MenuItem>
        <MenuItem disabled onSelect={() => onChoose("export")}>
          Export page
        </MenuItem>
        <MenuSeparator />
        <MenuItem tone="destructive" onSelect={() => onChoose("delete")}>
          Delete page
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

describe("Menu", () => {
  it("opens narrow command sheets after the pointer is released", async () => {
    const media = vi.spyOn(window, "matchMedia").mockReturnValue({ ...window.matchMedia(""), matches: true });
    try {
      const onChoose = vi.fn();
      const user = userEvent.setup();
      render(<Example onChoose={onChoose} />);
      const trigger = screen.getByRole("button", { name: "Open page actions" });

      await user.pointer({ keys: "[TouchA>]", target: trigger });
      expect(screen.queryByRole("menu")).toBeNull();
      await user.pointer({ keys: "[/TouchA]", target: trigger });
      expect(screen.getByRole("menu", { name: "Page actions" })).not.toBeNull();
      expect(onChoose).not.toHaveBeenCalled();

      await user.click(trigger);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(onChoose).not.toHaveBeenCalled();
    } finally {
      media.mockRestore();
    }
  });

  it("keeps keyboard opening immediate on narrow viewports", async () => {
    const media = vi.spyOn(window, "matchMedia").mockReturnValue({ ...window.matchMedia(""), matches: true });
    try {
      const onChoose = vi.fn();
      const user = userEvent.setup();
      render(<Example onChoose={onChoose} />);
      screen.getByRole("button", { name: "Open page actions" }).focus();
      await user.keyboard("{ArrowDown}");
      const firstItem = screen.getByRole("menuitem", { name: "Duplicate page" });
      await waitFor(() => expect(document.activeElement).toBe(firstItem));
      await user.keyboard("{Enter}");
      expect(onChoose).toHaveBeenCalledWith("duplicate");
    } finally {
      media.mockRestore();
    }
  });

  it("manages command focus, selection and focus return", async () => {
    const onChoose = vi.fn();
    const user = userEvent.setup();
    render(<Example onChoose={onChoose} />);

    const trigger = screen.getByRole("button", { name: "Open page actions" });
    trigger.focus();
    await user.keyboard("{Enter}");

    expect(screen.getByRole("menu", { name: "Page actions" })).not.toBeNull();
    const firstItem = screen.getByRole("menuitem", {
      name: "Duplicate page",
    });
    await waitFor(() => expect(document.activeElement).toBe(firstItem));

    await user.keyboard("{ArrowDown}{Enter}");

    expect(onChoose).toHaveBeenCalledWith("default");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("supports typeahead and skips disabled commands", async () => {
    const onChoose = vi.fn();
    const user = userEvent.setup();
    render(<Example onChoose={onChoose} />);

    const trigger = screen.getByRole("button", { name: "Open page actions" });
    trigger.focus();
    await user.keyboard("{Enter}de");

    const deleteItem = screen.getByRole("menuitem", { name: "Delete page" });
    await waitFor(() => expect(document.activeElement).toBe(deleteItem));
    await user.keyboard("{Enter}");

    expect(onChoose).toHaveBeenCalledWith("delete");
    expect(onChoose).not.toHaveBeenCalledWith("export");
  });

  it("leaves focus in the dialog its command opened", async () => {
    const user = userEvent.setup();
    let returned = 0;
    const closed: boolean[] = [];
    function Replaced() {
      const [editing, setEditing] = useState(false);
      return (
        <>
          <Menu>
            <MenuTrigger onFocus={() => returned++}>Open page actions</MenuTrigger>
            <MenuContent label="Page actions" onCloseAutoFocus={(event) => closed.push(event.defaultPrevented)}>
              <MenuItem onSelect={() => setEditing(true)}>Rename</MenuItem>
            </MenuContent>
          </Menu>
          <Dialog open={editing} onOpenChange={setEditing}>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Rename page</DialogTitle>
              <button type="button">Save</button>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<Replaced />);

    await user.click(screen.getByRole("button", { name: "Open page actions" }));
    returned = 0;
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    // Radix returns focus in a timer queued when the old surface unmounts.
    await new Promise((resolve) => setTimeout(resolve));

    expect(returned).toBe(0);
    expect(closed).toEqual([true]);
    expect(screen.getByRole("dialog", { name: "Rename page" }).contains(document.activeElement)).toBe(true);
  });

  // Radix moves focus in a timer, and a key that comes before the timer runs
  // would act on the item that was left. No timer runs between these keys.
  describe("with keys that come before any timer", () => {
    const active = () => document.activeElement!;
    const key = (name: string) => fireEvent.keyDown(active(), { key: name });
    function open(onChoose = vi.fn()) {
      render(<><Example onChoose={onChoose} /><button type="button">Next</button></>);
      const trigger = screen.getByRole("button", { name: "Open page actions" });
      act(() => trigger.focus());
      key("Enter");
      return { onChoose, trigger };
    }

    it.each([
      { keys: ["ArrowDown"], chosen: "default" },
      { keys: ["ArrowDown", "ArrowDown"], chosen: "delete" },
      { keys: ["ArrowDown", "ArrowDown", "ArrowDown"], chosen: "duplicate" },
      { keys: ["ArrowUp"], chosen: "delete" },
      { keys: ["End"], chosen: "delete" },
      { keys: ["End", "Home"], chosen: "duplicate" },
      { keys: ["s"], chosen: "default" },
      { keys: ["d"], chosen: "delete" },
      { keys: ["d", "d"], chosen: "duplicate" },
      { keys: ["d", "e"], chosen: "delete" },
      { keys: ["s", "e", "t", " ", "a"], chosen: "default" },
      { keys: ["e"], chosen: "duplicate" },
    ])("chooses $chosen after $keys", ({ keys, chosen }) => {
      const { onChoose } = open();
      keys.forEach(key);
      key("Enter");
      expect(onChoose.mock.calls).toEqual([[chosen]]);
    });

    it("starts a new search after a second", () => {
      vi.useFakeTimers();
      try {
        const { onChoose } = open();
        key("s");
        vi.advanceTimersByTime(1001);
        key("d");
        key("Enter");
        expect(onChoose.mock.calls).toEqual([["delete"]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("moves only in the submenu that has focus", () => {
      const onChoose = vi.fn();
      render(
        <DropdownMenu>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Move to</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem onSelect={() => onChoose("home")}>Home</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onChoose("work")}>Work</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuItem onSelect={() => onChoose("wait")}>Wait</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      );
      act(() => screen.getByRole("button", { name: "Open" }).focus());
      ["Enter", "ArrowRight", "w", "Enter"].forEach(key);
      expect(onChoose.mock.calls).toEqual([["work"]]);
    });

    it("is on the trigger again after a choice", async () => {
      const { onChoose, trigger } = open();
      await act(async () => { key("Enter"); });
      expect(onChoose).toHaveBeenCalledTimes(1);
      expect(active()).toBe(trigger);
    });

    it("leaves focus where the person moved while the menu closes", async () => {
      vi.useFakeTimers();
      try {
        open();
        await act(async () => { key("Enter"); });
        const next = screen.getByRole("button", { name: "Next" });
        act(() => next.focus());
        act(() => { vi.runAllTimers(); });
        expect(active()).toBe(next);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
