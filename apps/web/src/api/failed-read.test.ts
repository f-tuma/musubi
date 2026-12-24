import { EventMutationError } from "@musubi/types";
import { describe, expect, it } from "vitest";
import { ApiError, ApiResponseError } from "~/api/http";
import { keepsLoadedData, needsReload, readProblem } from "./failed-read";

describe("a read that failed after the data was loaded", () => {
  it.each([
    new TypeError("Failed to fetch"),
    new DOMException("Timed out", "TimeoutError"),
    new ApiResponseError(),
    ...[0, 408, 429, 500, 502, 503, 504].map((status) => new ApiError("Unavailable", status)),
  ])("keeps the data: $name $status", (error) => {
    expect(keepsLoadedData(error)).toBe(true);
  });

  it.each([new ApiResponseError(), new ApiError("Update Musubi", 426)])("asks for a reload when this version cannot read: $name $status", (error) => {
    expect(keepsLoadedData(error)).toBe(true);
    expect(needsReload(error)).toBe(true);
    expect(readProblem("calendar", error)).toEqual({ message: "The calendar could not be refreshed. Reload the page.", reload: true });
  });

  it.each([null, new TypeError("Failed to fetch"), new ApiError("Unavailable", 503)])("does not ask for a reload when the next read may work: %s", (error) => {
    expect(needsReload(error)).toBe(false);
    expect(readProblem("dates", error)).toEqual({ message: "These dates could not be loaded.", reload: false });
  });

  it.each([401, 403, 404])("takes the data away when access ended: %i", (status) => {
    expect(keepsLoadedData(new ApiError("Refused", status))).toBe(false);
    expect(keepsLoadedData(new EventMutationError("Refused", false, undefined, undefined, status))).toBe(false);
  });
});
