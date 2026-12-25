// Which origins Better Auth trusts for a given configuration. The configuration
// is read once per process, so each case runs in its own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

type Case = { env: Record<string, string>; trusted: string[]; refused: string[] };

// The phone app, and Apple's cross-site POST of the browser flow, on every server.
const everywhere = ["musubi://", "musubi:///onboarding/sync", "https://appleid.apple.com"];
const cases: Case[] = [
  {
    env: { ENVIRONMENT: "prod", BETTER_AUTH_URL: "https://calendar.example.com" },
    trusted: [...everywhere, "https://calendar.example.com", "https://calendar.example.com/login?error=oauth"],
    refused: [
      "https://musubi.pro", "https://dev.musubi.pro", "http://calendar.example.com",
      "https://calendar.example.com.attacker.test", "http://localhost:3000", "exp://192.168.1.2:8081",
    ],
  },
  {
    env: { ENVIRONMENT: "prod", BETTER_AUTH_URL: "https://musubi.pro" },
    trusted: [...everywhere, "https://musubi.pro", "https://musubi.pro/reset-password"],
    refused: ["https://dev.musubi.pro"],
  },
  {
    env: { ENVIRONMENT: "dev", BETTER_AUTH_URL: "https://dev.musubi.pro" },
    trusted: [...everywhere, "https://dev.musubi.pro", "http://localhost:3000", "exp://192.168.1.2:8081"],
    refused: ["https://musubi.pro"],
  },
];

async function check({ env, trusted, refused }: Case) {
  const { auth } = await import("./auth");
  const context = await auth.$context;
  for (const origin of trusted) assert.equal(context.isTrustedOrigin(origin), true, `${env.BETTER_AUTH_URL} trusts ${origin}`);
  for (const origin of refused) {
    assert.equal(context.isTrustedOrigin(origin), false, `${env.BETTER_AUTH_URL} refuses ${origin}`);
    // The served route refuses it as well, before anything is read or stored.
    const response = await auth.handler(new Request(`${env.BETTER_AUTH_URL}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL! },
      body: JSON.stringify({ provider: "google", callbackURL: origin }),
    }));
    assert.equal(response.status, 403, `${env.BETTER_AUTH_URL} refuses a return to ${origin}`);
  }
}

async function main() {
  const index = process.argv[2];
  if (index !== undefined) {
    await check(cases[Number(index)]!);
    process.exit(0); // the database pool is never used here and must not hold the process
  }
  for (const [position, { env }] of cases.entries()) {
    execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), String(position)], {
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        ...process.env,
        DATABASE_URL: "postgres://user:pass@127.0.0.1:1/test",
        BETTER_AUTH_SECRET: "trusted-origins-test-secret-0123456789", // gitleaks:allow -- test secret
        BETTER_AUTH_TRUSTED_ORIGINS: "",
        ...env,
      },
    });
  }
  console.log("trusted origins follow the configured address: OK");
}

main().catch((error) => { console.error(error); process.exit(1); });
