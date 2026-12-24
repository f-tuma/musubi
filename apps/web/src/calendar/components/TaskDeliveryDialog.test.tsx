import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TaskDeliverySchema, type TaskDeliveryTarget } from "@musubi/types";
import { afterEach, expect, it, vi } from "vitest";
import { TaskDeliveryDialog, taskDeliveryCanRetry } from "./TaskDeliveryDialog";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const target: TaskDeliveryTarget = { operationId: "11111111-1111-4111-8111-111111111111", calendarId: "mirror", calendarName: "Shared calendar", provider: "caldav", action: "create", status: "unconfirmed", revision: 4, owned: true, issue: "unconfirmed", updatedAt: new Date() };
it("never offers retry for uncertain create, unsupported recovery, conflicts or another member's destination", () => {
  expect(taskDeliveryCanRetry(target)).toBe(false);
  for (const issue of ["write-unsupported", "permission-unknown", "destination-unavailable", "conflict", "unconfirmed", "recovery-unavailable"] as const) expect(taskDeliveryCanRetry({ ...target, status: "blocked", issue })).toBe(false);
  expect(taskDeliveryCanRetry({ ...target, status: "not-written", issue: "delivery-failed", owned: false })).toBe(false);
  expect(taskDeliveryCanRetry({ ...target, status: "not-written", issue: "delivery-failed" })).toBe(true);
});
it("recovers a proven not-written target and hides private destination data after access loss", async () => {
  let revoked = false;
  let delivery = TaskDeliverySchema.parse({ taskId: "shared-task", localRevision: 4, targets: [{ ...target, status: "not-written", issue: "delivery-failed" }] });
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/retry")) delivery = { ...delivery, targets: [{ ...delivery.targets[0]!, status: "completed", issue: null }] };
    return new Response(JSON.stringify(revoked ? { error: "Access removed" } : delivery), { status: revoked ? 403 : 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TaskDeliveryDialog taskId={delivery.taskId} userId="me" onClose={vi.fn()} /></QueryClientProvider>);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getByText("Delivered", { exact: true })).toBeTruthy());
  expect(fetch.mock.calls.some(([url]) => url.endsWith(`/delivery/${target.operationId}/retry`))).toBe(true);
  revoked = true;
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(screen.queryByText(target.calendarName!)).toBeNull());
  expect(screen.getByText("Could not load task delivery.")).toBeTruthy();
  client.clear();
});
it("shows why a repetition change was refused and discards it", async () => {
  const refused = { ...target, action: "update" as const, status: "blocked" as const, issue: "write-unsupported" as const, reason: "recurrence-unsupported" as const, discardDrops: ["title" as const, "repetition" as const] };
  expect(taskDeliveryCanRetry(refused)).toBe(false);
  let delivery = TaskDeliverySchema.parse({ taskId: "refused-task", localRevision: 5, targets: [refused] });
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/discard-recurrence")) {
      delivery = { ...delivery, localRevision: 6, targets: [{ ...refused, operationId: "22222222-2222-4222-8222-222222222222", status: "completed", issue: null, reason: null }] };
      return new Response(JSON.stringify({ task: null, localCommitted: true, delivery }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(delivery), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TaskDeliveryDialog taskId={delivery.taskId} userId="me" onClose={vi.fn()} /></QueryClientProvider>);
  expect(await screen.findByText("Discard drops your title, repetition changes")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Discard change" }));
  await waitFor(() => expect(screen.getByText("Delivered", { exact: true })).toBeTruthy());
  const call = fetch.mock.calls.find(([url]) => url.endsWith(`/task-mutations/refused-task/delivery/${refused.operationId}/discard-recurrence`)) as unknown as [string, RequestInit] | undefined;
  expect(JSON.parse(String(call?.[1].body))).toEqual({ expectedRevision: 5 });
  client.clear();
});

it("offers no discard for a refused task the calendar never received", async () => {
  const refused = { ...target, action: "create" as const, status: "blocked" as const, issue: "write-unsupported" as const, reason: "recurrence-unsupported" as const };
  const delivery = TaskDeliverySchema.parse({ taskId: "refused-create", localRevision: 1, targets: [refused] });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(delivery), { status: 200, headers: { "content-type": "application/json" } })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TaskDeliveryDialog taskId={delivery.taskId} userId="me" onClose={vi.fn()} /></QueryClientProvider>);
  expect(await screen.findByText("This calendar can't store the new repetition")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Discard change" })).toBeNull();
  client.clear();
});

it("brings back a deleted task whose delete met a calendar change", async () => {
  const conflict = { ...target, calendarId: "home", calendarName: "Home calendar", action: "delete" as const, status: "conflict" as const, issue: "conflict" as const, reason: null, discardDrops: [] };
  expect(taskDeliveryCanRetry(conflict)).toBe(false);
  const delivery = TaskDeliverySchema.parse({ taskId: "deleted-task", localRevision: 7, targets: [conflict] });
  const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/discard-recurrence")
    ? { task: null, localCommitted: true, delivery: { ...delivery, localRevision: 8, targets: [] } } : delivery), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TaskDeliveryDialog taskId={delivery.taskId} userId="me" onClose={vi.fn()} /></QueryClientProvider>);
  expect(await screen.findByText("Discard brings the task back as the calendar has it")).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("button", { name: "Discard change" }));
  const call = fetch.mock.calls.find(([url]) => url.endsWith(`/task-mutations/deleted-task/delivery/${conflict.operationId}/discard-recurrence`)) as unknown as [string, RequestInit] | undefined;
  await waitFor(() => expect(JSON.parse(String(call?.[1].body))).toEqual({ expectedRevision: 7 }));
  client.clear();
});

it("names the dates a waiting repetition change would remove and applies it", async () => {
  const refused = { ...target, action: "update" as const, status: "blocked" as const, issue: null, reason: "unseen-dates" as const, unseenDates: ["2026-10-25T16:00:00Z", "2026-10-26"], discardDrops: ["repetition" as const] };
  let delivery = TaskDeliverySchema.parse({ taskId: "unseen-task", localRevision: 3, targets: [refused] });
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/retry")) delivery = { ...delivery, targets: [{ ...refused, status: "completed", reason: null }] };
    return new Response(JSON.stringify(delivery), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TaskDeliveryDialog taskId={delivery.taskId} userId="me" onClose={vi.fn()} /></QueryClientProvider>);
  expect(await screen.findByText("Apply removes 2026-10-25, 2026-10-26 from the calendar")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Discard change" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Apply" }));
  await waitFor(() => expect(screen.getByText("Delivered", { exact: true })).toBeTruthy());
  expect(fetch.mock.calls.some(([url]) => url.endsWith(`/delivery/${refused.operationId}/retry`))).toBe(true);
  client.clear();
});

it("lets the person remove or send again a task that may already be in the calendar", async () => {
  const waiting = { ...target, provider: "google", calendarId: "33333333-3333-4333-8333-333333333333", createUnconfirmed: "linked" as const };
  expect(taskDeliveryCanRetry(waiting)).toBe(false);
  const delivery = TaskDeliverySchema.parse({ taskId: "unconfirmed-create", localRevision: 3, targets: [waiting] });
  const fetch = vi.fn(async (url: string, init?: RequestInit) => new Response(JSON.stringify(init?.method === "DELETE" ? { task: null, localCommitted: true, id: "unconfirmed-create", revision: 4, removed: false }
    : url.endsWith("/resend-create") ? { task: null, localCommitted: true, delivery: { ...delivery, localRevision: 3, targets: [] } } : delivery), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TaskDeliveryDialog taskId={delivery.taskId} userId="me" onClose={vi.fn()} /></QueryClientProvider>);
  expect(await screen.findByText(/may already be in the calendar/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Discard change" })).toBeNull();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Send again" }));
  expect(await screen.findByText("If the first copy arrived, the calendar will have this task twice.")).toBeTruthy();
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/resend-create"))).toBe(false);
  await user.click(screen.getAllByRole("button", { name: "Send again" }).at(-1)!);
  const resend = await vi.waitFor(() => { const call = fetch.mock.calls.find(([url]) => url.endsWith(`/task-mutations/unconfirmed-create/delivery/${waiting.operationId}/resend-create`)); expect(call).toBeTruthy(); return call as unknown as [string, RequestInit]; });
  expect(JSON.parse(String(resend[1].body))).toEqual({ expectedRevision: 3 });
  client.clear();
});

it("removes a task that may already be in a linked calendar by unlinking that calendar", async () => {
  const waiting = { ...target, provider: "google", calendarId: "33333333-3333-4333-8333-333333333333", createUnconfirmed: "linked" as const };
  const delivery = TaskDeliverySchema.parse({ taskId: "unconfirmed-create", localRevision: 3, targets: [waiting] });
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => new Response(JSON.stringify(init?.method === "DELETE" ? { task: null, localCommitted: true, id: "unconfirmed-create", revision: 4, removed: false } : delivery), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TaskDeliveryDialog taskId={delivery.taskId} userId="me" onClose={vi.fn()} /></QueryClientProvider>);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Remove from Musubi" }));
  const removal = await vi.waitFor(() => { const call = fetch.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "DELETE"); expect(call).toBeTruthy(); return call as unknown as [string, RequestInit]; });
  expect(removal[0]).toMatch(/\/task-mutations\/unconfirmed-create$/);
  expect(JSON.parse(String(removal[1].body))).toEqual({ expectedRevision: 3, unlinkCalendarID: waiting.calendarId });
  client.clear();
});
