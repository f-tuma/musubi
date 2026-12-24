import { caldavUnreadTitle, type CaldavConnectedAccount } from "@musubi/types";
import { RefreshCw } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "~/components/ui/button";
import { ItemGroup } from "~/components/ui/item";
import { Row } from "~/components/ui/row";

/** The calendars of a just-connected account that could not be read, and the way to read them again. */
export function UnreadCalendars({
  account,
  busy,
  label,
  onRetry,
  retrying,
}: {
  account: CaldavConnectedAccount;
  busy: boolean;
  /** The account's name, as its row shows it. */
  label: string;
  onRetry: () => void;
  retrying: boolean;
}) {
  // The button is disabled while it reads, which drops focus. When the list is
  // still here afterwards, focus goes back to it.
  const retryRef = useRef<HTMLButtonElement>(null);
  const wasRetrying = useRef(retrying);
  useEffect(() => {
    if (wasRetrying.current && !retrying) retryRef.current?.focus();
    wasRetrying.current = retrying;
  }, [retrying]);
  return (
    <ItemGroup aria-label={`Calendars of ${label} not read`} role="group">
      <Row
        detail={label}
        label={caldavUnreadTitle(account)}
        layout="responsive-actions"
        role="status"
        trailing={
          <Button disabled={busy} loading={retrying} ref={retryRef} size="compact" variant="secondary" onClick={onRetry}>
            <RefreshCw aria-hidden="true" />
            Try again
          </Button>
        }
      />
      {account.unreadCalendars.map((calendar, index) => (
        <Row
          detail={calendar.reason}
          // Two calendars of one account can share a name.
          key={`${index}:${calendar.name}`}
          label={
            <span className="truncate" title={calendar.name}>
              {calendar.name}
            </span>
          }
        />
      ))}
    </ItemGroup>
  );
}
