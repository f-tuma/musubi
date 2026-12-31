import type { PersonEntry } from "@musubi/people";
import { UserRound } from "lucide-react";
import { Avatar, type AvatarProps } from "~/components/ui/avatar";

/** The photo of a person, or the initials. Somebody without a name gets a figure. */
export function PersonFace({ entry, size = "row" }: { entry: PersonEntry; size?: AvatarProps["size"] }) {
  return <Avatar image={entry.photo} initials={entry.initials ?? <UserRound className="size-1/2" strokeWidth={1.6} />} name={entry.name ?? ""} size={size} />;
}
