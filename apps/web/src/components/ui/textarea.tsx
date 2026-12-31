import * as React from "react";
import { cn } from "~/lib/utils";

/** The field owns its height: a drag handle would push the layer that holds it. */
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "min-h-24 w-full min-w-0 resize-none rounded-button border border-transparent bg-input in-data-[slot=item-group]:bg-panel px-3 py-3 text-14 leading-normal text-foreground transition-colors duration-fast placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:text-muted-foreground aria-invalid:border-destructive",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
