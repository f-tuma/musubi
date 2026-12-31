import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { createInterface } from "node:readline";

// A real musubi-syncd over fake providers, behind a door the test can shut.
// Both programs come from a musubi-sync checkout:
//   cargo build -p musubi-syncd -p musubi-testkit --bin musubi-syncd --bin client_fixture
// SYNCD_TARGET is the directory they are in, such as <checkout>/target/debug.

/** Of `crates/musubi-testkit/src/harness.rs`. */
export const ADMIN_KEY = "instance-admin-key-for-tests-0123456789";

export type DavAccount = { server_url: string; username: string; password: string };

export async function startCoreNode() {
  const target = process.env.SYNCD_TARGET;
  if (!target) throw new Error("SYNCD_TARGET is not set: the directory with musubi-syncd and client_fixture of musubi-sync.");
  const fixture = spawn(`${target}/client_fixture`, ["--syncd", `${target}/musubi-syncd`], { stdio: ["pipe", "pipe", "pipe"] });
  let log = "";
  fixture.stderr.on("data", (chunk: Buffer) => { log += chunk.toString(); });
  const lines = createInterface({ input: fixture.stdout });
  const first = await Promise.race([once(lines, "line"), once(fixture, "exit").then(() => undefined)]);
  if (!first) throw new Error(`musubi-syncd did not start:\n${log}`);
  const { url, dav } = JSON.parse(first[0] as string) as { url: string; dav: DavAccount };

  const sockets = new Set<Socket>();
  const calls: string[] = [];
  const door = {
    /** Every request that came through, as `METHOD path` with ids left out. */
    calls,
    open: true,
    /** Runs before a request is passed on. */
    before: undefined as undefined | ((call: string) => Promise<void>),
    /** Cuts what is open and refuses what comes. */
    shut() { door.open = false; for (const socket of sockets) socket.destroy(); },
  };
  const server = createServer((req, res) => {
    if (!door.open) { req.socket.destroy(); return; }
    const call = `${req.method} ${req.url!.split("?")[0].replace(/\/[^/]{20,}/g, "/{id}")}`;
    calls.push(call);
    void (async () => {
      await door.before?.(call);
      const passed = request(new URL(req.url!, url), { method: req.method, headers: req.headers });
      req.pipe(passed);
      const [answer] = await once(passed, "response") as [IncomingMessage];
      res.writeHead(answer.statusCode!, answer.headers);
      res.flushHeaders();
      answer.on("error", () => res.destroy()).pipe(res);
      res.on("close", () => passed.destroy());
    })().catch(() => res.destroy());
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Past the door, for what the test itself does in the core. */
    direct: url,
    dav, door,
    log: () => log,
    async stop() {
      door.shut();
      server.close();
      fixture.stdin.end();
      await once(fixture, "exit");
    },
  };
}
