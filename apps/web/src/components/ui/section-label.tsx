import * as React from "react";
import { cn } from "~/lib/utils";

type SectionLabelProps = React.ComponentProps<"h2"> & {
  level?: 2 | 3;
};

/** The quiet heading over a group. It names the group; it does not explain it. */
function SectionLabel({ className, level = 2, ...props }: SectionLabelProps) {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <Heading
      data-slot="section-label"
      className={cn("text-13 leading-none font-semibold text-muted-foreground", className)}
      {...props}
    />
  );
}

export { SectionLabel, type SectionLabelProps };
