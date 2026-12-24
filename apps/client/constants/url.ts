/**
 * The server until a person chooses one. A development build starts at the
 * local API, so that work in progress does not reach the hosted server unasked.
 */
export const defaultUrl = typeof __DEV__ !== "undefined" && __DEV__ ? "http://localhost:7531" : "https://musubi.pro";
export const apiVersion = "v1";
