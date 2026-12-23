// Imported before the production config, which reads its environment once. The
// OAuth client exists only here; the driver answers its token endpoint itself.
process.env.GOOGLE_WEB_CLIENT_ID = "auth-fixture-client";
process.env.GOOGLE_CLIENT_SECRET = "auth-fixture-secret";
export {};
