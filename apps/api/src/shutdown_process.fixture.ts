import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";

// The server as the image starts it, in a process of its own, and what lies
// outside of it: a mail server and a calendar provider on this machine. Both
// can hold an answer back, so that the server is stopped while it waits.

const API = fileURLToPath(new URL("../", import.meta.url));
export const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
};
const portOf = (server: Server) => (server.address() as AddressInfo).port;
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return portOf(server);
}
async function freePort() {
  const server = createTcpServer();
  const port = await listen(server);
  server.close();
  await once(server, "close");
  return port;
}
/** Fails instead of waiting forever for something that does not happen. */
export async function within<T>(ms: number, what: string, promise: Promise<T>) {
  let timer!: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not happen in ${ms} ms`)), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

/** A mail server with STARTTLS, which Musubi requires. It counts a message once it has all of it. */
export async function mailServer() {
  const directory = mkdtempSync(join(tmpdir(), "musubi-mail-"));
  const key = join(directory, "key.pem"), certificate = join(directory, "certificate.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", certificate], { stdio: "ignore" });
  const secure = { key: readFileSync(key), cert: readFileSync(certificate) };
  const mails: { to: string }[] = [];
  const sockets = new Set<Socket>();
  const mail = { onMessage: undefined as ((to: string) => Promise<void> | undefined) | undefined };
  function serve(socket: Socket, encrypted: boolean) {
    let buffer = "", to = "", inMessage = false;
    const say = (line: string) => { if (!socket.destroyed) socket.write(`${line}\r\n`); };
    socket.on("error", () => undefined);
    const read = (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      for (;;) {
        const end = buffer.indexOf(inMessage ? "\r\n.\r\n" : "\r\n");
        if (end < 0) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + (inMessage ? 5 : 2));
        if (inMessage) {
          inMessage = false;
          mails.push({ to });
          void Promise.resolve(mail.onMessage?.(to)).then(() => say("250 accepted"));
        } else if (/^EHLO/i.test(text)) say(encrypted ? "250 localhost" : "250-localhost\r\n250 STARTTLS");
        else if (/^STARTTLS/i.test(text)) {
          socket.off("data", read);
          say("220 go ahead");
          serve(new TLSSocket(socket, { isServer: true, ...secure }), true);
          return;
        } else if (/^RCPT TO:/i.test(text)) { to = /<(.*)>/.exec(text)![1]!; say("250 ok"); }
        else if (/^DATA/i.test(text)) { inMessage = true; say("354 go ahead"); }
        else if (/^QUIT/i.test(text)) { say("221 bye"); socket.end(); }
        else say("250 ok");
      }
    };
    socket.on("data", read);
  }
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.write("220 localhost ESMTP\r\n");
    serve(socket, false);
  });
  const port = await listen(server);
  return {
    mail, mails,
    env: { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(port), SMTP_FROM: "musubi@example.test", SMTP_USER: "", SMTP_PASS: "", NODE_EXTRA_CA_CERTS: certificate },
    close() { server.close(); for (const socket of sockets) socket.destroy(); rmSync(directory, { recursive: true, force: true }); },
  };
}

/** One calendar collection. It keeps what a PUT brings and lets the test decide when to answer. */
export async function calendarServer() {
  const objects = new Map<string, string>();
  const calendar = { puts: 0, onPut: undefined as (() => Promise<void> | undefined) | undefined };
  const server = createHttpServer((req, res) => void (async () => {
    let body = "";
    for await (const chunk of req) body += chunk;
    await answer(req.method!, req.url!, body, res);
  })().catch((error: unknown) => { console.error("calendar server:", error); res.destroy(); }));
  async function answer(method: string, path: string, body: string, res: ServerResponse) {
    if (method === "PROPFIND") {
      res.writeHead(207, { "content-type": "application/xml" });
      return res.end(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href><d:propstat><d:prop><d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
    }
    if (method === "GET") {
      const object = objects.get(path);
      res.writeHead(object ? 200 : 404, { "content-type": "text/calendar", ...(object && { etag: '"created"' }) });
      return res.end(object);
    }
    assert.equal(method, "PUT");
    calendar.puts += 1;
    objects.set(path, body);
    await calendar.onPut?.();
    if (res.destroyed) return;
    res.writeHead(201, { etag: '"created"' });
    res.end();
  }
  const port = await listen(server);
  return { calendar, origin: `http://127.0.0.1:${port}`, close() { server.close(); server.closeAllConnections(); } };
}

/** What the image runs, read from it: a wrapper around node can lose the signal. */
function imageCommand() {
  const command = /^CMD (\[.*\])$/m.exec(readFileSync(join(API, "Dockerfile"), "utf8"));
  const [program, ...args] = JSON.parse(command![1]!) as string[];
  if (program === "node") return { program: process.execPath, args };
  // Packages are at the root of the repository here and next to the API in the image.
  return { program: join(API, "../..", program!), args };
}

/** Every minute is every 200 ms: the passes that send mail run on that timer. */
const FAST_MINUTES = `data:text/javascript,${encodeURIComponent(
  "const start = setInterval; globalThis.setInterval = (run, ms, ...rest) => start(run, ms === 60000 ? 200 : ms, ...rest);",
)}`;

export type RunningServer = Awaited<ReturnType<typeof startServer>>;
export async function startServer(env: Record<string, string>) {
  const port = await freePort();
  const { program, args } = imageCommand();
  const child = spawn(program, args, {
    cwd: API,
    env: { ...process.env, ...env, API_SERVER_PORT: String(port), NODE_OPTIONS: `--import ${FAST_MINUTES}` },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  // The end of a container's first process ends all others in it. Here they are its process group.
  const endGroup = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } };
  process.once("exit", endGroup);
  let output = "";
  const lines = new Set<() => void>();
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += String(chunk); for (const look of lines) look(); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => { endGroup(); resolve({ code, signal }); for (const look of lines) look(); }));
  const logged = (message: string) => new Promise<boolean>((resolve) => {
    const look = () => {
      const found = output.includes(message);
      if (!found && child.exitCode === null && child.signalCode === null) return;
      lines.delete(look);
      resolve(found);
    };
    lines.add(look);
    look();
  });
  const server = {
    child, exited, logged, origin: `http://127.0.0.1:${port}`, port,
    output: () => output,
    /** Sends the signal a container gets and waits until the server acts on it, or is gone. */
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      const startedAt = performance.now();
      child.kill(signal);
      await within(10_000, "the start of the shutdown", logged("server.stopping"));
      return { startedAt, end: async () => ({ ...await within(40_000, "the end of the server", exited), ms: performance.now() - startedAt }) };
    },
    kill() { endGroup(); return exited; },
  };
  if (!await within(60_000, "the start of the server", logged("server.started"))) assert.fail(`the server did not start:\n${output.slice(-3000)}`);
  return server;
}

export async function refusesConnections(port: number) {
  const socket = connect(port, "127.0.0.1");
  try { await once(socket, "connect"); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ECONNREFUSED"; }
  finally { socket.destroy(); }
}
