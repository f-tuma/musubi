import { createServer, request, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retryDelay } from "@musubi/optimistic/retry";
import { keepStream } from "./keptStream";

// The pauses are short here; the library, the socket and the server are real.
vi.mock("@musubi/optimistic/retry", () => ({ retryDelay: vi.fn(() => 5) }));

/** The part of XMLHttpRequest the library uses, as React Native reports it. */
class Xhr {
  static LOADING = 3;
  static DONE = 4;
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
    const failed = () => {
      if (this.aborted) return;
      this.status = 0; this.readyState = 4;
      this.onreadystatechange(); this.onerror();
    };
    this.sent.on("error", failed);
    this.sent.on("response", (answer) => {
      this.status = answer.statusCode!;
      answer.setEncoding("utf8");
      const report = (state: number) => { if (!this.aborted) { this.readyState = state; this.onreadystatechange(); } };
      answer.on("data", (part: string) => { this.responseText += part; report(3); });
      answer.on("error", failed);
      answer.on("end", () => report(4));
    });
    this.sent.end();
  }
  abort() { this.aborted = true; this.sent.destroy(); }
}

let answer: (request: IncomingMessage, response: ServerResponse) => void;
let connections = 0;
let most = 0;
const server = createServer((asked, response) => {
  connections += 1; most = Math.max(most, connections);
  response.on("close", () => { connections -= 1; });
  answer(asked, response);
});
let url: string;
let stream: ReturnType<typeof keepStream> | undefined;
const on = { opened: vi.fn(), message: vi.fn(), lost: vi.fn() };
const failuresSoFar = () => vi.mocked(retryDelay).mock.calls.map(([failures]) => failures);

beforeEach(async () => {
  vi.stubGlobal("XMLHttpRequest", Xhr);
  vi.clearAllMocks();
  most = 0;
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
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
  expect(connections).toBe(1);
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
