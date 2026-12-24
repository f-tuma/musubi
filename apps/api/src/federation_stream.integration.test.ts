// Two other Musubi servers as processes of their own, and this process as the
// server whose clients read calendars from them. Real sockets, real streams.
import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request, type Response } from "express";
import { inArray } from "drizzle-orm";
import { PRODUCT_VERSION } from "@musubi/types";

process.env.CALDAV_ENC_KEY ??= "33".repeat(32);
process.env.FEDERATION_ALLOW_PRIVATE_HOSTS = "true";
if (process.env.ENVIRONMENT !== "test") throw new Error("ENVIRONMENT=test is required");

// Loaded after the environment above is set.
const hub = import("./handlers/stream");

const REMOTE_USER = "remote-user";

async function serve(port: number, userOf: (req: IncomingMessage) => { id: string; isExternal: boolean }) {
  // The users here are not signed in; session_ends.integration.test.ts covers that.
  const handlerStream = (await hub).createStreamHandler(async () => true);
  const app = express().use(express.json());
  app.get("/api/v1/server", (_req, res) => void res.json({ version: PRODUCT_VERSION }));
  app.get("/api/stream", (req, res) => handlerStream(Object.assign(req, { user: userOf(req) }) as Request, res));
  const server = app.listen(port, "127.0.0.1");
  await once(server, "listening");
  return { app, port: (server.address() as AddressInfo).port, server };
}

async function servePeer() {
  const { notifyCalendarMembers } = await hub;
  const { app, port, server } = await serve(Number(process.argv[3]), (req) => {
    process.send!({ connected: req.headers.authorization });
    req.socket.once("close", () => process.send!({ closed: true }));
    return { id: REMOTE_USER, isExternal: true };
  });
  app.post("/api/v1/federation/accept", (_req, res) => void res.json({ memberToken: "accepted", userID: REMOTE_USER }));
  process.on("message", (id) => {
    if (id === "drop") return server.closeAllConnections();
    notifyCalendarMembers([REMOTE_USER], "event_updated", { id });
  });
  process.send!({ port });
}

/** The next message of the peer that has `key`. */
async function said(peer: ChildProcess, key: "closed" | "connected" | "port") {
  for (;;) {
    const [message] = await once(peer, "message", { signal: AbortSignal.timeout(20_000) });
    if (key in message) return message[key];
  }
}

async function main() {
  const { db, musubiAccounts, upsertMusubiAccount, user } = await import("@musubi/db");
  const { auth, observeAddressProof } = await import("@musubi/auth");
  const { startFederatedStreams, updateFederatedStreams } = await import("./federation_stream");
  const { encryptSecret } = await import("./sync/crypto");
  const { handlerDeleteMusubiAccount, handlerFederationConnect } = await import("./handlers/federation");
  const peers: ChildProcess[] = [];
  const startPeer = async (port = 0) => {
    const peer = fork(__filename, ["peer", String(port)]);
    peers.push(peer);
    return { peer, port: await said(peer, "port") as number };
  };

  const [ann, bob] = [`stream-ann-${randomUUID()}`, `stream-bob-${randomUUID()}`];
  const userOf = (req: IncomingMessage) => ({ id: String(req.headers["x-user"]), isExternal: false });
  const { app, port, server: home } = await serve(0, userOf);
  const signedIn = (handler: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response) => handler(Object.assign(req, { user: { ...userOf(req), email: "user@example.test", name: "User" } }) as Request, res);
  app.post("/connection", signedIn(handlerFederationConnect));
  app.delete("/connection", signedIn(handlerDeleteMusubiAccount));
  const homeOrigin = `http://127.0.0.1:${port}`;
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

  /** Connect the user to the server, or disconnect them, as their client does. */
  async function change(method: "DELETE" | "POST", userID: string, server: string) {
    const response = await fetch(`${homeOrigin}/connection`, {
      body: JSON.stringify({ server, token: "invite" }),
      headers: { "content-type": "application/json", "x-user": userID },
      method,
    });
    assert.equal(response.status, 200, await response.text());
  }

  try {
    const [first, other] = await Promise.all([startPeer(), startPeer()]);
    const [firstOrigin, otherOrigin] = [first, other].map(({ port }) => `http://127.0.0.1:${port}`) as [string, string];
    await db.insert(user).values([ann, bob].map((id) => ({ email: `${id}@example.test`, id, name: id })));
    await upsertMusubiAccount(ann, firstOrigin, REMOTE_USER, encryptSecret("token"));
    await upsertMusubiAccount(ann, otherOrigin, REMOTE_USER, encryptSecret("token"));
    await upsertMusubiAccount(bob, otherOrigin, REMOTE_USER, encryptSecret("token"));

    const connected = (server: string) => ({ payload: { server, upstreamType: "connected" }, type: "federated_sync" });
    const live = (server: string) => ({ payload: { server, upstreamType: "event_updated" }, type: "federated_sync" });

    // Streams ask for a read when they open, because of what came before. Those
    // that open together ask for one, and it names no server.
    const annClient = await client(ann);
    await annClient.hears(1);
    const bobClient = await client(bob);
    await bobClient.hears(1);

    first.peer.send("live");
    await annClient.hears(2);
    first.peer.kill("SIGKILL");
    await once(first.peer, "exit");
    // Whatever is saved there while no stream is open is told to nobody.
    await upsertMusubiAccount(ann, firstOrigin, REMOTE_USER, encryptSecret("replaced"));
    const back = await startPeer(first.port);
    assert.equal(await said(back.peer, "connected"), "Bearer replaced", "a stream opens again with the token of now");
    await annClient.hears(3);
    back.peer.send("live");
    await annClient.hears(4);
    other.peer.send("live");
    await Promise.all([annClient.hears(5), bobClient.hears(2)]);
    assert.deepEqual(annClient.told, [
      { payload: { upstreamType: "connected" }, type: "federated_sync" }, live(firstOrigin), connected(firstOrigin), live(firstOrigin), live(otherOrigin)]);
    assert.deepEqual(bobClient.told, [connected(otherOrigin), live(otherOrigin)], "a client that sees nothing of a server is not asked");

    // A server that is connected while the client is online is live at once.
    const opened = said(back.peer, "connected");
    await change("POST", bob, firstOrigin);
    assert.equal(await opened, "Bearer accepted");
    await bobClient.hears(3);
    back.peer.send("live");
    await Promise.all([annClient.hears(6), bobClient.hears(4)]);

    // Disconnected, it is silent at once. The other server and the other user stay live.
    const closed = said(back.peer, "closed");
    await change("DELETE", bob, firstOrigin);
    await closed;
    back.peer.send("live");
    await annClient.hears(7);
    other.peer.send("live");
    await Promise.all([annClient.hears(8), bobClient.hears(5)]);
    assert.deepEqual(annClient.told.slice(5), [live(firstOrigin), live(firstOrigin), live(otherOrigin)]);
    assert.deepEqual(bobClient.told.slice(2), [connected(firstOrigin), live(firstOrigin), live(otherOrigin)]);

    // The proof of an address deletes the account's connections, and with them the streams.
    observeAddressProof(updateFederatedStreams);
    const ended = said(other.peer, "closed");
    const email = `${bob}@example.test`;
    const otp = await auth.api.createVerificationOTP({ body: { email, type: "email-verification" } });
    await auth.api.verifyEmailOTP({ body: { email, otp } });
    await ended;
    other.peer.send("live");
    await annClient.hears(9);
    assert.equal(bobClient.told.length, 5, "a deleted connection says nothing more");

    // A server that is disconnected while its read still waits is not read any more.
    const briefly = said(back.peer, "connected");
    await change("POST", bob, firstOrigin);
    await briefly;
    back.peer.send("live");
    await bobClient.hears(6);
    await change("DELETE", bob, firstOrigin);

    // A server that drops the stream again and again is asked after longer and longer pauses.
    const pauses: number[] = [];
    for (let drop = 0; drop < 2; drop++) {
      const again = said(other.peer, "connected");
      const since = performance.now();
      other.peer.send("drop");
      await again;
      pauses.push(performance.now() - since);
    }
    assert.ok(pauses[0]! >= 2_000 && pauses[1]! >= 4_000, `${pauses}`);
    // A read waits for 5 seconds at most, and the two pauses took longer.
    assert.deepEqual(bobClient.told.slice(5), [live(firstOrigin)], "a server that is gone was read");

    // Connecting a server does not wait for such a pause.
    const third = said(other.peer, "connected");
    other.peer.send("drop");
    await said(other.peer, "closed");
    const since = performance.now();
    await change("POST", ann, otherOrigin);
    await third;
    assert.ok(performance.now() - since < 4_000, "a pause of 8 seconds or more was not ended");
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

  // Without a database every lookup fails. The wait for the next one lets the
  // process end, so this timer only runs when something else holds it.
  startFederatedStreams(ann, () => {});
  setTimeout(() => {
    console.error("The process did not end.");
    process.exit(1);
  }, 3_000).unref();
}

void (process.argv[2] === "peer" ? servePeer() : main()).catch((error) => {
  console.error(error);
  process.exit(1);
});
