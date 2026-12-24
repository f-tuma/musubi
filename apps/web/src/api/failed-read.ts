import { ApiResponseError } from "./http";

/** The answers that end access to what is on screen. */
const ACCESS_ENDED = [401, 403, 404];

/**
 * May what was read before stay on screen although reading it again failed?
 * Only an answer that ends access takes it away; every other failure says
 * something about the server or the way to it, not about the person's data.
 */
export function keepsLoadedData(error: unknown) {
  const { status } = error as { status?: unknown };
  return typeof status !== "number" || !ACCESS_ENDED.includes(status);
}

const UPGRADE_REQUIRED = 426;

/**
 * Does the page itself have to be loaded again? The server refuses this version
 * of the app, or its answer is not one this version understands. The same read
 * would end the same way however often it is repeated.
 */
export function needsReload(error: unknown) {
  return error instanceof ApiResponseError || (error as { status?: unknown } | null | undefined)?.status === UPGRADE_REQUIRED;
}

export type ReadProblem = Readonly<{ message: string; reload: boolean }>;

const problem = (message: string) => ({
  again: { message, reload: false },
  reload: { message: `${message} Reload the page.`, reload: true },
});
const PROBLEMS = {
  calendar: problem("The calendar could not be refreshed."),
  dates: problem("These dates could not be loaded."),
};

/** The server did not take a change of this version of the app. */
export const SAVE_NEEDS_RELOAD: ReadProblem = problem("Your changes could not be saved.").reload;

/** The same, when an earlier attempt may have saved one of them. */
export const MAYBE_SAVED_NEEDS_RELOAD: ReadProblem = problem("Your changes may not have been saved.").reload;

/** What to tell the person about a failed read. The same problem is the same object. */
export function readProblem(what: keyof typeof PROBLEMS, error: unknown): ReadProblem {
  return PROBLEMS[what][needsReload(error) ? "reload" : "again"];
}
