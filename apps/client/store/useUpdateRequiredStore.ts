import { create } from "zustand";

type Required = { apiUrl: string; minClientVersion: string };

/** The server that refuses this version of the app, and the oldest one it takes. */
export const useUpdateRequiredStore = create<{ required: Required | null; require: (required: Required) => void }>((set) => ({
  required: null,
  require: (required) => set({ required }),
}));

/** The oldest version a 426 answer names. */
export function minClientVersionOf(body: string): string {
  try {
    const { minClientVersion } = JSON.parse(body);
    if (typeof minClientVersion === "string") return minClientVersion;
  } catch {
    // A 426 that is not ours still refuses this version.
  }
  return "newer";
}
