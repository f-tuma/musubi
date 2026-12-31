import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "~/lib/utils";
import { Spinner } from "~/components/ui/spinner";

/**
 * Musubi's one action. Primary is the same fill as a selection; destructive is
 * the only control filled with red. A control that cannot be used turns quiet
 * instead of fading, so its label stays readable. Focus rings come from the
 * global keyboard focus mode, never from the button.
 */
const buttonVariants = cva(
  "relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-button font-sans font-semibold whitespace-nowrap no-underline transition-colors duration-fast select-none disabled:cursor-not-allowed disabled:not-aria-busy:text-muted-foreground data-[loading]:cursor-wait [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        primary: "bg-primary text-primary-foreground hover:enabled:bg-primary-hover active:enabled:bg-primary-press disabled:not-aria-busy:bg-secondary",
        secondary:
          "bg-secondary text-foreground hover:enabled:bg-secondary-hover active:enabled:bg-secondary-press aria-expanded:bg-secondary-press aria-pressed:bg-primary aria-pressed:text-primary-foreground in-data-[slot=item-group]:not-aria-pressed:bg-panel",
        // Inside a selected surface (`data-inverse`, e.g. the selected page row)
        // the quiet action takes the fill's text instead of vanishing into it.
        ghost:
          "bg-transparent text-muted-foreground hover:enabled:bg-hover hover:enabled:text-foreground active:enabled:bg-press aria-expanded:bg-hover aria-expanded:text-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground in-data-[inverse]:text-primary-foreground-secondary in-data-[inverse]:hover:enabled:bg-primary-foreground/15 in-data-[inverse]:hover:enabled:text-primary-foreground in-data-[inverse]:aria-expanded:bg-primary-foreground/15 in-data-[inverse]:aria-expanded:text-primary-foreground",
        destructive: "bg-destructive text-destructive-foreground hover:enabled:bg-destructive-hover active:enabled:bg-destructive-press disabled:not-aria-busy:bg-secondary",
        link: "rounded-bar text-foreground underline decoration-border-strong underline-offset-4 hover:enabled:decoration-current",
      },
      size: {
        default: "h-control px-4 text-15",
        compact: "h-control-compact px-3 text-13",
        icon: "size-control",
        "icon-compact": "size-control-compact",
        // The phone's floating create action: in thumb reach, over the grid.
        fab: "size-14 rounded-surface shadow-floating [&_svg:not([class*='size-'])]:size-5",
      },
    },
    compoundVariants: [{ variant: "link", className: "h-auto px-0" }],
    defaultVariants: {
      variant: "primary",
      size: "default",
    },
  },
);

type ButtonProps = React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    /** Keeps the button's width and announces the wait through aria-busy. */
    loading?: boolean;
  };

function Button({
  className,
  variant = "primary",
  size = "default",
  asChild = false,
  loading = false,
  disabled,
  children,
  type,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot.Root : "button";

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      data-loading={loading ? "" : undefined}
      aria-busy={loading || undefined}
      disabled={asChild ? undefined : disabled || loading}
      type={asChild ? undefined : (type ?? "button")}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    >
      {asChild ? (
        children
      ) : (
        <>
          <span className={cn("inline-flex min-w-0 items-center justify-center gap-2", loading && "opacity-0")}>
            {children}
          </span>
          {loading ? (
            <span className="absolute inset-0 grid place-items-center">
              <Spinner />
            </span>
          ) : null}
        </>
      )}
    </Comp>
  );
}

export { Button, buttonVariants, type ButtonProps };
