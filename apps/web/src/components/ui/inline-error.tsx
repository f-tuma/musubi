import * as React from "react";
import { CircleAlert } from "lucide-react";
import { cn } from "~/lib/utils";

type InlineErrorProps = React.ComponentProps<"div"> & {
  actions?: React.ReactNode;
  requestId?: string;
};

/** What went wrong, next to where it went wrong. The request ID is for a bug report. */
function InlineError({ actions, children, className, requestId, ...props }: InlineErrorProps) {
  return (
    <div
      data-slot="inline-error"
      role="alert"
      className={cn("flex items-center gap-3 rounded-column bg-secondary px-4 py-3 text-14 in-data-[slot=item-group]:bg-panel leading-normal text-foreground", className)}
      {...props}
    >
      <CircleAlert aria-hidden="true" className="size-4 flex-none text-destructive" strokeWidth={1.8} />
      <div className="grid min-w-0 flex-1 gap-1">
        <p>{children}</p>
        {requestId ? <span className="tabular-nums text-12 text-muted-foreground">Request ID: {requestId}</span> : null}
      </div>
      {actions ? <div className="ml-auto flex flex-none items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export { InlineError, type InlineErrorProps };
