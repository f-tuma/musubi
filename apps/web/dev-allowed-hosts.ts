/**
 * Hosts the Vite and Storybook dev servers answer to: loopback, plus the
 * comma-separated names in `DEV_ALLOWED_HOSTS`. The list is never empty, since
 * Storybook drops its host check for an empty list on `--host 0.0.0.0`.
 */
export const devAllowedHosts = [
	"localhost",
	...(process.env.DEV_ALLOWED_HOSTS ?? "")
		.split(",")
		.map((host) => host.trim())
		.filter(Boolean),
];
