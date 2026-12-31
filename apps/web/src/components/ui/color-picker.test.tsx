import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ColorPicker } from "~/components/ui/color-picker";

function renderPicker(
  onChange: (value: string) => void,
  overrides: Partial<React.ComponentProps<typeof ColorPicker>> = {},
) {
  return render(
    <ColorPicker
      label="New calendar color"
      onChange={onChange}
      value="#88BDFE"
      {...overrides}
    />,
  );
}

describe("ColorPicker", () => {
  it("opens on the value and chooses a named color by keyboard", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    renderPicker(onChange);

    const trigger = screen.getByRole("button", { name: "New calendar color: Sky" });
    await user.click(trigger);

    const sky = screen.getByRole("option", { name: "Sky" });
    await waitFor(() => expect(document.activeElement).toBe(sky));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(sky.getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("option")).toHaveLength(10);

    await user.keyboard("{ArrowRight}{Enter}");

    expect(onChange).toHaveBeenCalledWith("#FE967D");
    expect(screen.queryByRole("listbox")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("shows a foreign color as the nearest one without writing it back", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    renderPicker(onChange, { value: "#1A4FA0" });

    await user.click(screen.getByRole("button", { name: "New calendar color: Sky" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "Sky" })));
    await user.keyboard("{ArrowRight}{Escape}");

    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("limits Outlook to its palette and snaps selection to the nearest color", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    renderPicker(onChange, { provider: "microsoft", value: "#70B1E6" });

    await user.click(screen.getByRole("button", { name: "New calendar color: Light Blue" }));

    expect(screen.getAllByRole("option")).toHaveLength(9);
    expect(screen.getByRole("option", { name: "Light Blue" }).getAttribute("aria-selected")).toBe("true");
    expect(onChange).not.toHaveBeenCalled();
  });
});
