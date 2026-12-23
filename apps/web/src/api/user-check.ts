import { USER_CHECKED_HEADER } from "@musubi/types";
import { getServerOrigin } from "./query-keys";

/**
 * Whether the server refuses a change that arrives under somebody else's
 * session. An older server ignores the header that names the person, so this
 * holds only while the server keeps saying it: an answer without the word, a
 * lost answer or a lost stream may mean that another version answers next.
 */
let checkedBy: string | undefined;
/** Counts the moments after which a request sent earlier proves nothing. */
let turns = 0;

export function serverChecksUser() {
  return checkedBy === getServerOrigin();
}

export function forgetUserCheck() {
  checkedBy = undefined;
  turns += 1;
}

if (typeof window !== "undefined") window.addEventListener("online", forgetUserCheck);

/** Call before a signed-in request is sent; the result takes its answer. */
export function expectUserCheck(requestId: string) {
  const [origin, turn] = [getServerOrigin(), turns];
  return (response: Response) => {
    // The browser may answer from its cache, with the headers of that day.
    if (response.headers.get(USER_CHECKED_HEADER) !== requestId) forgetUserCheck();
    else if (turn === turns) checkedBy = origin;
  };
}
