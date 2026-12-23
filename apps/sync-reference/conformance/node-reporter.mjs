// Node's structured reporter is a test dependency port, never a sync implementation.
// Why a case failed (its error, the child's stdout and stderr) is kept, bounded
// together to DIAGNOSTIC_LIMIT characters (errors first, then stderr, then
// stdout): the runner writes it, redacted, to a file beside the receipt, never
// into it. Each text is redacted here, whole, before it is cut, so a cut never
// leaves part of a secret behind.
import { redactChildOutput } from "./redact.mjs";

const DIAGNOSTIC_LIMIT = 64_000, ERROR_LIMIT = 8_000;
// Raw output kept per stream before redaction; past it the stream counts as
// cut and redactChildOutput ends it where no secret can be split.
const RAW_LIMIT = 4 * DIAGNOSTIC_LIMIT;
const redact = (text, complete = true) => redactChildOutput(text, [process.env], { complete });
const failure = error => { const cause = error?.cause ?? error; return redact(String(cause?.stack ?? cause?.message ?? cause)).slice(0, ERROR_LIMIT); };
const rawStream = () => ({ text: "", complete: true });
const append = (stream, text) => { const room = RAW_LIMIT - stream.text.length; if (text.length > room) stream.complete = false; stream.text += text.slice(0, Math.max(0, room)); };
export default async function* report(source) {
  const cases = [], errors = [], supplemental = [], passedLogCases = [], completionMarkers = [], stdout = rawStream(), stderr = rawStream();
  let skipped = 0, todo = 0, failures = 0, diagnostics = 0;
  const budget = text => { const part = text.slice(0, Math.max(0, DIAGNOSTIC_LIMIT - diagnostics)); diagnostics += part.length; return part; };
  for await (const event of source) {
    const data = event.data ?? {};
    if (["test:pass", "test:fail"].includes(event.type)) {
      const skip = Boolean(data.skip), pending = Boolean(data.todo);
      skipped += Number(skip); todo += Number(pending); failures += Number(event.type === "test:fail");
      cases.push({ name: typeof data.name === "string" ? data.name.slice(0, 256) : "invalid-name", status: event.type === "test:pass" ? "passed" : "failed", skipped: Number(skip), todo: Number(pending) });
      if (event.type === "test:fail") errors.push([cases.at(-1), failure(data.details?.error)]);
    }
    if (event.type === "test:stderr" && typeof data.message === "string") append(stderr, data.message);
    if (event.type === "test:stdout" && typeof data.message === "string") append(stdout, data.message);
    if (event.type === "test:stdout" && typeof data.message === "string") {
      for (const line of data.message.split("\n")) {
        if (/^SYNC_CONFORMANCE_COMPLETE:[a-z0-9/_.:-]{1,199}$/.test(line.trim())) completionMarkers.push(line.trim());
        const label = /^(?:PASS (.+)|Reference[^]*?: (.+): PASS)$/.exec(line.trim()); if (label) passedLogCases.push(label[1] ?? label[2]);
        try { const value = JSON.parse(line); if (value?.schemaVersion === 1 && value.suite === "reference-cross-account") supplemental.push(value); } catch { /* Unstructured diagnostics are not proof. */ }
      }
    }
  }
  for (const [item, error] of errors) item.error = budget(error) || "[diagnostic limit reached]";
  const kept = { stderr: budget(redact(stderr.text, stderr.complete)), stdout: budget(redact(stdout.text, stdout.complete)) };
  yield `${JSON.stringify({ schemaVersion: 1, kind: "sync-conformance-node-result", cases, skipped, todo, failures, supplemental, passedLogCases, completionMarkers, stdout: kept.stdout, stderr: kept.stderr })}\n`;
}
