import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "~/lib/utils";

/**
 * A group of rows on one sunken plane, divided by hairlines. Settings, lists
 * of calendars, connected accounts: anything that reads as a list of things.
 *
 * `tiles` gives each row a plane of its own, for lists of people and things to
 * pick from. `panel` is one light plane on a sunken surface.
 */
const itemGroupVariants = cva("group/item-group flex flex-col", {
  variants: {
    variant: {
      divided: "divide-y divide-border overflow-hidden rounded-control bg-sunken",
      tiles: "gap-1 rounded-panel bg-sunken p-1.5",
      panel: "overflow-hidden rounded-control bg-panel",
    },
  },
  defaultVariants: { variant: "divided" },
});

function ItemGroup({ className, variant, ...props }: React.ComponentProps<"div"> & VariantProps<typeof itemGroupVariants>) {
  return (
    <div
      data-slot="item-group"
      data-variant={variant ?? "divided"}
      className={cn(itemGroupVariants({ variant }), className)}
      {...props}
    />
  );
}

/**
 * One thing shown beside its list: a sunken plane with its actions and fields.
 * It carries the slot of a group, so every control on it turns light.
 */
function ItemPanel({ className, ...props }: React.ComponentProps<"section">) {
  return <section data-slot="item-group" className={cn("flex flex-col gap-6 rounded-surface bg-sunken p-5 lg:p-6", className)} {...props} />;
}

/**
 * One row. Every row in Musubi has the same height floor, the same inset and
 * the same slots, so lists line up wherever they appear.
 */
const itemVariants = cva(
  "group/item flex w-full min-w-0 items-center gap-3 bg-transparent text-left text-muted-foreground in-data-[variant=tiles]:rounded-row in-data-[variant=tiles]:bg-panel",
  {
    variants: {
      size: {
        default: "min-h-row px-4 py-2",
        compact: "min-h-control px-3 py-1.5",
      },
      interactive: {
        true: "cursor-pointer transition-colors duration-fast focus-inset hover:not-disabled:bg-hover active:not-disabled:bg-press disabled:cursor-not-allowed data-[selected]:bg-primary data-[selected]:text-primary-foreground data-[selected]:hover:not-disabled:bg-primary-hover data-[selected]:active:not-disabled:bg-primary-press",
        false: "",
      },
      tone: {
        default: "",
        destructive: "text-destructive",
      },
    },
    defaultVariants: {
      size: "default",
      interactive: false,
      tone: "default",
    },
  },
);

function Item({
  className,
  size,
  interactive,
  tone,
  asChild = false,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof itemVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "div";
  return (
    <Comp
      data-slot="item"
      data-size={size ?? "default"}
      data-tone={tone && tone !== "default" ? tone : undefined}
      className={cn(itemVariants({ size, interactive, tone }), className)}
      {...props}
    />
  );
}

/** Leading glyph, avatar or colour dot. Takes a 20 px column so labels align down the list. */
function ItemMedia({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      aria-hidden="true"
      data-slot="item-media"
      className={cn(
        "grid min-w-5 flex-none place-content-center text-muted-foreground group-data-[selected]/item:text-current [&_svg:not([class*='size-'])]:size-4.5",
        className,
      )}
      {...props}
    />
  );
}

function ItemContent({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="item-content" className={cn("grid min-w-0 flex-1 gap-0.5", className)} {...props} />;
}

function ItemTitle({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="item-title"
      className={cn("flex min-w-0 items-center gap-2 text-15 font-semibold text-foreground group-disabled/item:text-muted-foreground group-data-[selected]/item:text-current", className)}
      {...props}
    />
  );
}

/** One short line. A row that needs two lines to explain itself should be two rows or a help "?". */
function ItemDescription({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="item-description"
      className={cn("truncate text-13 leading-snug text-muted-foreground group-data-[selected]/item:text-primary-foreground-secondary", className)}
      {...props}
    />
  );
}

/** A value read at a glance, trailing: "10 min", "Monday". */
function ItemValue({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="item-value"
      className={cn("max-w-2/5 truncate text-14 text-muted-foreground group-data-[selected]/item:text-primary-foreground-secondary", className)}
      {...props}
    />
  );
}

function ItemActions({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="item-actions" className={cn("flex flex-none items-center gap-1", className)} {...props} />;
}

export { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemPanel, ItemTitle, ItemValue, itemVariants };
