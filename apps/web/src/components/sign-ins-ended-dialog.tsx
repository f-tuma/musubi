import { signInsEndedNotice } from "@musubi/types";
import { useNavigate, useSearch } from "@tanstack/react-router";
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
  const notice = signInsEndedNotice(useSearch({ strict: false }));
  const navigate = useNavigate();
  if (!notice) return null;

  // The address holds the notice, so a reload before it is closed shows it again.
  const close = () => void navigate({
    replace: true,
    search: (current) => ({ ...current, signInsEnded: undefined }),
    to: ".",
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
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
