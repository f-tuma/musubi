import { caldavHasFailedCalendar, caldavNotAllowedTitle, caldavUnreadTitle, type CaldavConnectedAccount } from "@musubi/types";
import { Alert } from "react-native";
import { userFacingError } from "@/lib/network";

/**
 * After a CalDAV account was connected while some of its calendars were not
 * read: names them and offers Try again. `readAgain` reads the account and
 * answers what is still not read; that is named again, and nothing left ends
 * it. Each calendar is judged on its own: when only calendars Musubi may not
 * read are left, also right after the connect, they are named without Try
 * again. A failed read offers Try again with its reason.
 */
export function alertUnreadCalendars(
  account: CaldavConnectedAccount,
  readAgain: () => Promise<CaldavConnectedAccount | undefined>,
) {
  const offer = (title: string, message: string) =>
    Alert.alert(title, message, [
      { style: "cancel", text: "Later" },
      {
        text: "Try again",
        onPress: () => {
          readAgain().then(
            (left) => {
              if (left) name(left);
            },
            (error: unknown) => offer("The calendars could not be read", userFacingError(error)),
          );
        },
      },
    ]);
  const name = (left: CaldavConnectedAccount) => {
    if (!caldavHasFailedCalendar(left)) return alertNotAllowedCalendars(left);
    offer(caldavUnreadTitle(left), left.unreadCalendars.map((calendar) => `${calendar.name}: ${calendar.reason}`).join("\n"));
  };
  name(account);
}

/** After a connect that succeeded but passed over calendars Musubi may not
 * read: names them. Reading again changes nothing, so there is no Try again. */
export function alertNotAllowedCalendars(account: CaldavConnectedAccount) {
  Alert.alert(
    caldavNotAllowedTitle(account),
    account.unreadCalendars.map((calendar) => calendar.name).join("\n"),
    [{ text: "OK" }],
  );
}
