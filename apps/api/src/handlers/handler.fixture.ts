import { EventEmitter } from "node:events";

export type Answer = { body: any; status: number };
type Handler = (req: never, res: never) => Promise<unknown>;

/** What a handler answers to the person. */
export async function call(handler: Handler, userID: string, req: { body?: unknown; params?: Record<string, string> } = {}): Promise<Answer> {
  const answer: Answer = { body: undefined, status: 0 };
  const res = {
    json(value: unknown) { answer.body = JSON.parse(JSON.stringify(value)); return res; },
    status(code: number) { answer.status = code; return res; },
  };
  await handler({ params: {}, ...req, user: { id: userID, name: userID, email: `${userID}@example.test` } } as never, res as never);
  return answer;
}

/** The messages one device of the person receives. */
export async function listen(userID: string) {
  const { createStreamHandler } = await import("./stream");
  const messages: { type: string; payload: Record<string, unknown> }[] = [];
  const req = Object.assign(new EventEmitter(), { user: { id: userID, isExternal: true } });
  const res = Object.assign(new EventEmitter(), {
    end() {}, flushHeaders() {}, setHeader() {},
    write(frame: string) {
      const data = /^data: (.*)$/m.exec(frame);
      if (data) messages.push(JSON.parse(data[1]!));
    },
  });
  await createStreamHandler(async () => true)(req as never, res as never);
  return { messages, close: () => res.emit("close") };
}
