import { create } from "zustand";
import { cacheGetServicesSync, cacheSetServices } from "@/services/eventsCache";

type ServicesStore = {
  /** What one server said it offers; without `services` it offers everything. */
  known: { apiUrl: string; services?: string[] } | null;
  learn: (apiUrl: string, services: string[] | undefined) => void;
};

export const useServicesStore = create<ServicesStore>((set) => ({
  known: cacheGetServicesSync(),
  learn: (apiUrl, services) => {
    const known = { apiUrl, services };
    set({ known });
    cacheSetServices(known).catch((error) => console.warn("Could not keep what the server offers:", error));
  },
}));
