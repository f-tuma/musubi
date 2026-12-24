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
