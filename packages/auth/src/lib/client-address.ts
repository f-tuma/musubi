/**
 * The client's address as the API resolved it from the socket and the trusted
 * proxies (Express `trust proxy`). The API sets this header on every request
 * and drops a copy the client sent, so Better Auth's limits and the session's
 * address use the same address as the API's own limits, and nobody can choose
 * it by sending a header.
 */
export const CLIENT_ADDRESS_HEADER = "x-musubi-client-address";

/** Better Auth's `advanced.ipAddress`: read only the header above. */
export const clientAddressOptions = { ipAddressHeaders: [CLIENT_ADDRESS_HEADER] };
