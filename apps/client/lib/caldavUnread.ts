import { caldavUnreadTitle, type CaldavConnectedAccount } from "@musubi/types";
import { Alert } from "react-native";
import { userFacingError } from "@/lib/network";

/**
 * After a CalDAV account was connected while some of its calendars were not
 * read: names them and offers Try again, which runs `readAgain` until it
 * succeeds or the person leaves it for later.
 */
export function alertUnreadCalendars(account: CaldavConnectedAccount, readAgain: () => Promise<void>) {
  const offer = (title: string, message: string) =>
    Alert.alert(title, message, [
      { style: "cancel", text: "Later" },
      {
        text: "Try again",
        onPress: () => {
          readAgain().catch((error: unknown) =>
            offer("The calendars could not be read", userFacingError(error)),
          );
        },
      },
    ]);
  offer(
    caldavUnreadTitle(account),
    account.unreadCalendars.map((calendar) => `${calendar.name}: ${calendar.reason}`).join("\n"),
  );
}
