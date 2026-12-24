/**
 * Reads the text of a successful answer. Musubi answers in JSON, so anything
 * else came from something in between, such as the sign-in page of a public
 * network: the server was not reached, which is a failed connection.
 */
export function jsonAnswer(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TypeError("Something other than the Musubi server answered.");
  }
}
