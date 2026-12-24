import { EventMutationError } from "@musubi/types";
import { describe, expect, it } from "vitest";
import { ApiError, ApiResponseError } from "~/api/http";
import { keepsLoadedData } from "./failed-read";

describe("a read that failed after the data was loaded", () => {
  it.each([
    new TypeError("Failed to fetch"),
    new DOMException("Timed out", "TimeoutError"),
    new ApiResponseError(),
    ...[0, 408, 429, 500, 502, 503, 504].map((status) => new ApiError("Unavailable", status)),
  ])("keeps the data: $name $status", (error) => {
    expect(keepsLoadedData(error)).toBe(true);
  });

  it.each([401, 403, 404])("takes the data away when access ended: %i", (status) => {
    expect(keepsLoadedData(new ApiError("Refused", status))).toBe(false);
    expect(keepsLoadedData(new EventMutationError("Refused", false, undefined, undefined, status))).toBe(false);
  });
});
