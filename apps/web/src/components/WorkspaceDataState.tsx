import { RouteState } from "~/components/route-state";
import { Button } from "~/components/ui/button";

type WorkspaceDataStateProps = {
  detail: string;
  kind: "error" | "loading" | "offline";
  onRetry?: () => void;
  /** Only a reload of the page can help: it replaces the retry. */
  reload?: boolean;
  requestId?: string;
  title: string;
  /** What the person changed and the server does not have. */
  unsaved?: string;
};

export function WorkspaceDataState({ detail, kind, onRetry, reload = false, requestId, title, unsaved }: WorkspaceDataStateProps) {
  return (
    <RouteState
      actions={reload
        ? <Button onClick={() => window.location.reload()}>Reload</Button>
        : onRetry ? <Button onClick={onRetry}>Try again</Button> : undefined}
      busy={kind === "loading"}
      description={unsaved ? <>{detail}<strong className="mt-3 block font-semibold wrap-break-word text-foreground">{unsaved}</strong></> : detail}
      requestId={requestId}
      title={title}
    />
  );
}
