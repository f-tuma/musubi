import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useReadAgain } from "./use-read-again";

const read = vi.fn();
const failed: Parameters<typeof useReadAgain>[0] = { fetching: false, problem: "Failed.", read, retryAt: undefined };
const start = (initialProps = failed) => renderHook(useReadAgain, { initialProps });

beforeEach(() => {
  vi.useFakeTimers();
  // The longest pause of each window: 1 s, 2 s, 4 s…
  vi.spyOn(Math, "random").mockReturnValue(1);
  read.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("reads again after growing pauses and says so all the while", () => {
  const hook = start();
  for (const [reads, pause] of [1_000, 2_000, 4_000].entries()) {
    vi.advanceTimersByTime(pause - 1);
    expect(read).toHaveBeenCalledTimes(reads);
    vi.advanceTimersByTime(1);
    expect(read).toHaveBeenCalledTimes(reads + 1);
    hook.rerender({ ...failed, fetching: true, problem: undefined });
    expect(hook.result.current).toBe("Failed.");
    vi.advanceTimersByTime(60_000);
    expect(read).toHaveBeenCalledTimes(reads + 1);
    hook.rerender(failed);
    expect(hook.result.current).toBe("Failed.");
  }
});

it("stops when a read succeeds, and starts with the short pause next time", () => {
  const hook = start();
  hook.rerender({ ...failed, fetching: true });
  hook.rerender({ ...failed, problem: undefined });
  expect(hook.result.current).toBeUndefined();
  vi.advanceTimersByTime(60_000);
  expect(read).not.toHaveBeenCalled();
  hook.rerender(failed);
  vi.advanceTimersByTime(1_000);
  expect(read).toHaveBeenCalledOnce();
});

it("waits as long as the server asks, and not after the screen is gone", () => {
  const hook = start({ ...failed, retryAt: Date.now() + 20_000 });
  vi.advanceTimersByTime(19_999);
  expect(read).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(read).toHaveBeenCalledOnce();
  hook.rerender({ ...failed, retryAt: Date.now() + 5_000 });
  hook.unmount();
  vi.advanceTimersByTime(60_000);
  expect(read).toHaveBeenCalledOnce();
});
