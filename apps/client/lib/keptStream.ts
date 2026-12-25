import EventSource, { type ErrorEvent, type ExceptionEvent, type MessageEvent, type TimeoutEvent } from "react-native-sse";
import { retryDelay } from "@musubi/optimistic/retry";

/** The server pings every 25 s (`handlers/stream.ts`). Two and a half pings without a word mean a dead connection. */
export const SILENT_MS = 62_500;

/** The library gives everything received so far to `_handleEvent`, which its types leave out. */
const Library = EventSource as unknown as new (...options: ConstructorParameters<typeof EventSource>) => EventSource & {
  _handleEvent(received: string): void;
};

/** One connection. The library reopens after an end, but never says it ended, and it passes no ping on. */
class Connection extends Library {
  private began = false;

  constructor(url: string, headers: Record<string, string>, private heard: () => void, readonly ended: () => void) {
    // The server's own `retry:` line replaces this interval.
    super(url, { headers, timeoutBeforeConnection: 0, pollingInterval: 1 });
  }

  open() {
    if (this.began) return this.ended();
    this.began = true;
    super.open();
  }

  _handleEvent(received: string) {
    this.heard();
    super._handleEvent(received);
  }
}

type Listeners = {
  opened: () => void;
  message: (event: MessageEvent) => void;
  /** `status` is 0 without an answer. May close the stream for good. */
  lost: (status: number, body: string) => void;
};

/**
 * Keeps one connection to `url`. A lost one is opened again after a pause that
 * grows with each failure in a row, has a cap and a random part, whatever ended
 * the connection. One that says nothing for `SILENT_MS`, also before its first
 * answer, is lost too. There is never more than one connection or one waiting try.
 */
export function keepStream(url: string, headers: Record<string, string>, on: Listeners) {
  let connection: Connection | undefined;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let heardAt = 0;
  let failures = 0;
  let inBackground = false;
  let isOpen = false;
  let closed = false;

  function drop() {
    clearTimeout(waiting);
    clearTimeout(silence);
    const last = connection;
    connection = undefined;
    isOpen = false;
    last?.close();
  }

  function connect() {
    drop();
    const current = new Connection(url, headers, () => { if (connection === current) heard(); }, () => lost(0, ""));
    connection = current;
    heard();

    function lost(status: number, body: string) {
      if (connection !== current) return;
      drop();
      failures += 1;
      waiting = setTimeout(connect, retryDelay(failures, Math.random()));
      on.lost(status, body);
    }

    current.addEventListener("open", () => {
      if (connection !== current) return;
      isOpen = true;
      failures = 0;
      on.opened();
    });
    current.addEventListener("message", (event) => {
      if (connection === current) on.message(event);
    });
    current.addEventListener("error", (event: ErrorEvent | TimeoutEvent | ExceptionEvent) => {
      if (event.type !== "error") return lost(0, "");
      // Reported while the body still arrives and again when it is whole.
      if (event.xhrStatus === 426 && event.xhrState !== 4) return;
      lost(event.xhrStatus, event.message);
    });
  }

  function heard() {
    heardAt = Date.now();
    listen();
  }

  /** The clock counts the time asleep as well, which a timer may not. A clock set back counts as silence too. */
  const silentFor = () => Math.abs(Date.now() - heardAt);

  /** In the background the system may hold back data and timers, so silence says nothing there. */
  function listen() {
    clearTimeout(silence);
    if (!inBackground) silence = setTimeout(() => connection?.ended(), SILENT_MS - silentFor());
  }

  function tryNow() {
    if (closed) return;
    if (isOpen && silentFor() < SILENT_MS) return listen();
    failures = 0;
    connect();
  }

  connect();
  return {
    /** The network is back: no pause, and the pauses start anew. An open stream stays unless it went silent. */
    tryNow,
    /** The app left the screen: silence no longer ends the stream. */
    background() {
      inBackground = true;
      clearTimeout(silence);
    },
    /** The person is back: like a network that is back, and silence counts again. */
    foreground() {
      inBackground = false;
      tryNow();
    },
    close() {
      closed = true;
      drop();
    },
  };
}
