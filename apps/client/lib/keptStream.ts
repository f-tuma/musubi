import EventSource, { type ErrorEvent, type ExceptionEvent, type MessageEvent, type TimeoutEvent } from "react-native-sse";
import { retryDelay } from "@musubi/optimistic/retry";

/** One connection. The library reopens after an end, but never says it ended. */
class Connection extends EventSource {
  private began = false;

  constructor(url: string, headers: Record<string, string>, private ended: () => void) {
    // The server's own `retry:` line replaces this interval.
    super(url, { headers, timeoutBeforeConnection: 0, pollingInterval: 1 });
  }

  open() {
    if (this.began) return this.ended();
    this.began = true;
    super.open();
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
 * the connection. There is never more than one connection or one waiting try.
 */
export function keepStream(url: string, headers: Record<string, string>, on: Listeners) {
  let connection: Connection | undefined;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let isOpen = false;
  let closed = false;

  function drop() {
    clearTimeout(waiting);
    const last = connection;
    connection = undefined;
    isOpen = false;
    last?.close();
  }

  function connect() {
    drop();
    const current = new Connection(url, headers, () => lost(0, ""));
    connection = current;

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

  connect();
  return {
    /** The network or the person is back: no pause, and the pauses start anew. */
    tryNow() {
      if (closed || isOpen) return;
      failures = 0;
      connect();
    },
    close() {
      closed = true;
      drop();
    },
  };
}
