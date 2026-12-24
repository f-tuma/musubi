import { create } from "zustand";

/** How much the line about unsaved changes takes above the tab bar; 0 without one. */
export const useUnsavedBarStore = create<{ height: number }>(() => ({ height: 0 }));
