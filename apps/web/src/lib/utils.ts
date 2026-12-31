import { radii, shadows, typeSizes } from "@musubi/design-system";
import { createCn } from "cn/config";

/**
 * Class merging taught Musubi's theme. The default engine only knows
 * Tailwind's scale, so without this `text-13` would read as a colour and
 * survive next to `text-15` instead of being replaced by it.
 */
export const cn = createCn({
  extend: {
    theme: {
      text: Object.keys(typeSizes),
      radius: Object.keys(radii),
      spacing: ["control", "control-compact", "row", "sidebar", "inspector", "popover", "dialog", "safe-bottom"],
      shadow: Object.keys(shadows),
      breakpoint: ["sm", "md", "lg"],
      container: ["compact", "form", "default", "wide"],
      tracking: ["normal", "wide"],
    },
    classGroups: {
      duration: [{ duration: ["panel", "fast", "standard", "slow"] }],
      "focus-inset": ["focus-inset"],
      "long-list-row": ["long-list-row"],
      z: [{ z: ["dialog-overlay", "dialog", "popover", "dialog-overlay-elevated", "dialog-elevated", "popover-elevated"] }],
    },
  },
});
