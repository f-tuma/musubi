import { showToast } from "@/components/ui/Toast";
import { userFacingError } from "@/lib/network";
import { ChangeError } from "@/services/changes";

/** For a failed quick change: says it once, here or in the list of unsaved changes. */
export const showUnlisted = (fallback: string) => (error: unknown) => {
  if (error instanceof ChangeError && error.listed) return;
  showToast({ message: userFacingError(error, fallback) });
};
