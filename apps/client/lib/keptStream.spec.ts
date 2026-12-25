import { createServer, request, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retryDelay } from "@musubi/optimistic/retry";
import { keepStream, SILENT_MS } from "./keptStream";

// The pauses are short here; the library, the socket and the server are real.
vi.mock("@musubi/optimistic/retry", () => ({ retryDelay: vi.fn(() => 5) }));

/** The part of XMLHttpRequest the library uses, as React Native reports it. */
class Xhr {
  static LOADING = 3;
  static DONE = 4;
  /** Every request, and those the phone still holds. */
  static all: Xhr[] = [];
  static held = new Set<Xhr>();
  readyState = 0;
  status = 0;
  responseText = "";
  timeout = 0;
  onreadystatechange = () => {};
  onerror = () => {};
  private sent!: ClientRequest;
  private aborted = false;
  open(method: string, url: string) { this.sent = request(url, { method, agent: false }); }
  setRequestHeader(name: string, value: string) { this.sent.setHeader(name, value); }
  send() {
    Xhr.all.push(this); Xhr.held.add(this);
    most = Math.max(most, Xhr.held.size);
    const failed = () => {
      if (this.aborted) return;
      this.status = 0; this.done();
      this.onreadystatechange(); this.onerror();
    };
    this.sent.on("error", failed);
    this.sent.on("response", (answer) => {
      this.status = answer.statusCode!;
      answer.setEncoding("utf8");
      const report = (state: number) => { if (!this.aborted) { if (state === 4) this.done(); else this.readyState = state; this.onreadystatechange(); } };
      answer.on("data", (part: string) => { this.responseText += part; report(3); });
      answer.on("error", failed);
      answer.on("end", () => report(4));
    });
    this.sent.end();
  }
  /** React Native's own timeout: a `timeout` event, which the library does not listen to, and no `error`. */
  timeOut() { this.done(); this.onreadystatechange(); this.abort(); }
  abort() { this.aborted = true; Xhr.held.delete(this); this.sent.destroy(); }
  private done() { this.readyState = 4; Xhr.held.delete(this); }
}

let answer: (request: IncomingMessage, response: ServerResponse) => void;
/** The most requests held at one time. */
let most = 0;
const server = createServer((asked, response) => {
  answer(asked, response);
});
let url: string;
let stream: ReturnType<typeof keepStream> | undefined;
const on = { opened: vi.fn(), message: vi.fn(), lost: vi.fn() };
const failuresSoFar = () => vi.mocked(retryDelay).mock.calls.map(([failures]) => failures);

beforeEach(async () => {
  vi.stubGlobal("XMLHttpRequest", Xhr);
  vi.clearAllMocks();
  most = 0; Xhr.all = []; Xhr.held.clear();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.useRealTimers();
  stream?.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  vi.unstubAllGlobals();
});

it("counts refusals, ends and broken connections in a row, and starts anew after an open", async () => {
  const answers = [
    (response: ServerResponse) => response.writeHead(503).end("busy"),
    (response: ServerResponse) => response.destroy(),
    (response: ServerResponse) => response.writeHead(200).end("retry: 5\n\n"),
    (response: ServerResponse) => response.writeHead(200).write('data: {"a":1}\n\n'),
  ];
  answer = (_, response) => { answers.shift()!(response); };
  stream = keepStream(url, { Authorization: "Bearer synthetic" }, on);
  await vi.waitFor(() => expect(on.message).toHaveBeenCalledOnce());
  expect(failuresSoFar()).toEqual([1, 2, 1]);
  expect(on.lost.mock.calls.map(([status]) => status)).toEqual([503, 0, 0]);
  expect(on.opened).toHaveBeenCalledTimes(2);
  expect(most).toBe(1);
});

it("drops the waiting try when it is asked to try now", async () => {
  vi.mocked(retryDelay).mockReturnValueOnce(60_000);
  let asked = 0;
  answer = (_, response) => { if (++asked === 1) response.writeHead(503).end(); else response.writeHead(200).write("retry: 5\n\n"); };
  stream = keepStream(url, {}, on);
  await vi.waitFor(() => expect(on.lost).toHaveBeenCalledOnce());
  stream.tryNow(); stream.tryNow();
  await vi.waitFor(() => expect(on.opened).toHaveBeenCalledOnce());
  stream.tryNow();
  expect(on.opened).toHaveBeenCalledOnce();
  expect(Xhr.held.size).toBe(1);
  expect(most).toBe(1);
});

it("starts the pauses anew when it is asked to try now", async () => {
  answer = (_, response) => { response.writeHead(503).end(); };
  stream = keepStream(url, {}, on);
  vi.mocked(retryDelay).mockReturnValueOnce(5).mockReturnValueOnce(60_000).mockReturnValueOnce(60_000);
  await vi.waitFor(() => expect(failuresSoFar()).toEqual([1, 2]));
  stream.tryNow();
  await vi.waitFor(() => expect(failuresSoFar()).toEqual([1, 2, 1]));
});

it("opens nothing after it was closed from the answer that ended it", async () => {
  let asked = 0;
  answer = (_, response) => { asked += 1; response.writeHead(426).end('{"minClientVersion":"9.8.7"}'); };
  on.lost.mockImplementationOnce(() => stream!.close());
  stream = keepStream(url, {}, on);
  await vi.waitFor(() => expect(on.lost).toHaveBeenCalledExactlyOnceWith(426, '{"minClientVersion":"9.8.7"}'));
  stream.tryNow();
  // Longer than the pause of 5 ms a try would have waited.
  await new Promise((done) => setTimeout(done, 50));
  expect(asked).toBe(1);
});

// The clock and the timers are moved by hand; `waitFor` moves them by 50 ms for each look.
const byHand = () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); };
const opensAndHolds = (_: IncomingMessage, response: ServerResponse) => { held = response; response.writeHead(200).write("retry: 5\n\n"); };
let held: ServerResponse;
const opened = (times: number) => vi.waitFor(() => expect(on.opened).toHaveBeenCalledTimes(times));

it("keeps a stream that pings, and opens a silent one again", async () => {
  byHand();
  answer = opensAndHolds;
  stream = keepStream(url, {}, on);
  await opened(1);
  for (let pings = 1; pings <= 4; pings++) {
    vi.advanceTimersByTime(SILENT_MS - 1_000);
    held.write(": ping\n\n");
    await vi.waitFor(() => expect(Xhr.all[0]!.responseText.split("ping")).toHaveLength(pings + 1), { interval: 5 });
  }
  expect(Xhr.all).toHaveLength(1);
  expect(on.lost).not.toHaveBeenCalled();
  vi.advanceTimersByTime(SILENT_MS);
  expect(on.lost).toHaveBeenCalledExactlyOnceWith(0, "");
  await opened(2);
  expect(Xhr.all).toHaveLength(2);
  expect(most).toBe(1);
});

it.each([
  ["times out before any answer", () => Xhr.all[0]!.timeOut()],
  ["never gets an answer", () => {}],
])("tries again when a request %s", async (_, end) => {
  byHand();
  let asked = 0;
  answer = (request, response) => { if (++asked > 1) opensAndHolds(request, response); };
  stream = keepStream(url, {}, on);
  await vi.waitFor(() => expect(asked).toBe(1));
  end();
  vi.advanceTimersByTime(SILENT_MS);
  expect(on.lost).toHaveBeenCalledExactlyOnceWith(0, "");
  await opened(1);
  expect(asked).toBe(2);
  expect(most).toBe(1);
});

it("lets a stream be silent in the background, and replaces it when the person is back", async () => {
  byHand();
  answer = opensAndHolds;
  stream = keepStream(url, {}, on);
  await opened(1);
  stream.background();
  held.write(": ping\n\n");
  await vi.waitFor(() => expect(Xhr.all[0]!.responseText).toContain("ping"));
  vi.advanceTimersByTime(600_000);
  expect(on.lost).not.toHaveBeenCalled();
  expect(Xhr.all).toHaveLength(1);
  stream.foreground();
  await opened(2);
  stream.foreground();
  expect(Xhr.all).toHaveLength(2);
  expect(most).toBe(1);
});

it("counts the silence of the background once the person is back", async () => {
  byHand();
  answer = opensAndHolds;
  stream = keepStream(url, {}, on);
  await opened(1);
  stream.background();
  vi.advanceTimersByTime(SILENT_MS - 10_000);
  stream.foreground();
  expect(Xhr.held.size).toBe(1);
  expect(on.lost).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect(on.lost).toHaveBeenCalledExactlyOnceWith(0, "");
  await opened(2);
  expect(most).toBe(1);
});

it("replaces a stream that went silent while the timers slept when the network is back", async () => {
  byHand();
  answer = opensAndHolds;
  stream = keepStream(url, {}, on);
  await opened(1);
  vi.setSystemTime(Date.now() + SILENT_MS);
  stream.tryNow();
  await opened(2);
  // The new stream has its own silence to wait for.
  vi.advanceTimersByTime(SILENT_MS - 5_000);
  expect(Xhr.all).toHaveLength(2);
  expect(most).toBe(1);
  stream.close();
  expect(vi.getTimerCount()).toBe(0);
});
