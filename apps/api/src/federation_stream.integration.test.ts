// Two other Musubi servers as processes of their own, and this process as the
// server whose clients read calendars from them. Real sockets, real streams.
import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Request, Response } from "express";
import { inArray } from "drizzle-orm";
import { PRODUCT_VERSION } from "@musubi/types";

process.env.CALDAV_ENC_KEY ??= "33".repeat(32);
process.env.FEDERATION_ALLOW_PRIVATE_HOSTS = "true";
if (process.env.ENVIRONMENT !== "test") throw new Error("ENVIRONMENT=test is required");

// Loaded after the environment above is set.
const hub = import("./handlers/stream");

const REMOTE_USER = "remote-user";

async function serve(port: number, userOf: (req: IncomingMessage) => { id: string; isExternal: boolean }) {
  const { handlerStream } = await hub;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === "/api/v1/server") return void res.end(JSON.stringify({ version: PRODUCT_VERSION }));
    if (req.url !== "/api/stream") return void res.writeHead(404).end();
    void handlerStream(Object.assign(req, { user: userOf(req) }) as unknown as Request, res as unknown as Response);
  }).listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function servePeer() {
  const { notifyCalendarMembers } = await hub;
  const server = await serve(Number(process.argv[3]), () => {
    process.send!({ connected: true });
    return { id: REMOTE_USER, isExternal: true };
  });
  process.on("message", (id) => notifyCalendarMembers([REMOTE_USER], "event_updated", { id }));
  process.send!({ port: (server.address() as AddressInfo).port });
}

/** The next message of the peer that has `key`. */
async function said(peer: ChildProcess, key: "connected" | "port") {
  for (;;) {
    const [message] = await once(peer, "message", { signal: AbortSignal.timeout(20_000) });
    if (key in message) return message[key];
  }
}

async function main() {
  const { db, musubiAccounts, upsertMusubiAccount, user } = await import("@musubi/db");
  const { encryptSecret } = await import("./sync/crypto");
  const peers: ChildProcess[] = [];
  const startPeer = async (port = 0) => {
    const peer = fork(__filename, ["peer", String(port)]);
    peers.push(peer);
    return { peer, port: await said(peer, "port") as number };
  };

  const [ann, bob] = [`stream-ann-${randomUUID()}`, `stream-bob-${randomUUID()}`];
  const home = await serve(0, (req) => ({ id: String(req.headers["x-user"]), isExternal: false }));
  const homeOrigin = `http://127.0.0.1:${(home.address() as AddressInfo).port}`;
  const closing = new AbortController();

  /** A client of the home server, with all it was told. */
  async function client(userID: string) {
    const told: { payload: Record<string, unknown>; type: string }[] = [];
    const news = new EventEmitter();
    const response = await fetch(`${homeOrigin}/api/stream`, { headers: { "x-user": userID }, signal: closing.signal });
    void (async () => {
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of response.body!) {
        text += decoder.decode(chunk, { stream: true });
        const frames = text.split("\n\n");
        text = frames.pop()!;
        for (const frame of frames) if (frame.startsWith("data: ")) told.push(JSON.parse(frame.slice(6)));
        news.emit("heard");
      }
    })().catch((error) => { if (!closing.signal.aborted) throw error; });
    return {
      told,
      async hears(count: number) {
        const signal = AbortSignal.timeout(20_000);
        while (told.length < count) await once(news, "heard", { signal });
      },
    };
  }

  try {
    const [first, other] = await Promise.all([startPeer(), startPeer()]);
    const [firstOrigin, otherOrigin] = [first, other].map(({ port }) => `http://127.0.0.1:${port}`) as [string, string];
    await db.insert(user).values([ann, bob].map((id) => ({ email: `${id}@example.test`, id, name: id })));
    await upsertMusubiAccount(ann, firstOrigin, REMOTE_USER, encryptSecret("token"));
    await upsertMusubiAccount(ann, otherOrigin, REMOTE_USER, encryptSecret("token"));
    await upsertMusubiAccount(bob, otherOrigin, REMOTE_USER, encryptSecret("token"));

    const joined = Promise.all([said(first.peer, "connected"), said(other.peer, "connected")]);
    const annClient = await client(ann);
    await joined;
    const bobJoined = said(other.peer, "connected");
    const bobClient = await client(bob);
    await bobJoined;

    const live = (server: string) => ({ payload: { server, upstreamType: "event_updated" }, type: "federated_sync" });
    first.peer.send("live");
    await annClient.hears(1);
    assert.deepEqual(annClient.told, [live(firstOrigin)], "a first connect asks for no read");

    first.peer.kill("SIGKILL");
    await once(first.peer, "exit");
    // Whatever was saved there while no stream was open is told to nobody.
    const back = await startPeer(first.port);
    await said(back.peer, "connected");
    await annClient.hears(2);
    assert.deepEqual(annClient.told[1], { payload: { server: firstOrigin, upstreamType: "reconnected" }, type: "federated_sync" });

    back.peer.send("live again");
    await annClient.hears(3);
    other.peer.send("live");
    await Promise.all([annClient.hears(4), bobClient.hears(1)]);
    assert.deepEqual(annClient.told.slice(2), [live(firstOrigin), live(otherOrigin)], "one connect asks for one read");
    assert.deepEqual(bobClient.told, [live(otherOrigin)], "a client that sees nothing of that server is not asked");
    console.log("federated stream reconnect integration: OK");
  } finally {
    closing.abort();
    for (const peer of peers) peer.kill("SIGKILL");
    home.closeAllConnections();
    home.close();
    await db.delete(musubiAccounts).where(inArray(musubiAccounts.userID, [ann, bob]));
    await db.delete(user).where(inArray(user.id, [ann, bob]));
    await db.$client.end();
  }
}

void (process.argv[2] === "peer" ? servePeer() : main()).catch((error) => {
  console.error(error);
  process.exit(1);
});
