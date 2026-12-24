import { vi } from "vitest";

// A spec that needs another secure store or database mocks it itself.
vi.mock("expo-secure-store", async () => (await import("./phone")).secureStorePlatform());
vi.mock("expo-sqlite", async () => (await import("./phone")).sqliteFilesPlatform());
