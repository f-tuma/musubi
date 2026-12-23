import { signInsEndedCookieNotice } from "@musubi/types";
import { closeSignInsEnded, useSignInsEnded } from "~/auth/sign-ins-ended";
import { useSessionUser } from "~/auth/use-session-user";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";

/** Says once, over whatever page the sign-in returned to, that it ended others. */
export function SignInsEndedDialog() {
  const ended = useSignInsEnded();
  // Public pages ask for the session only when there is something to say.
  return ended ? <Notice ended={ended} /> : null;
}

function Notice({ ended }: { ended: string }) {
  const notice = signInsEndedCookieNotice(ended, useSessionUser().user?.id);
  if (!notice) return null;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) closeSignInsEnded(); }}>
      <DialogContent size="compact">
        <DialogHeader>
          <DialogTitle>{notice.title}</DialogTitle>
          <DialogDescription>{notice.message}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button>Continue</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
