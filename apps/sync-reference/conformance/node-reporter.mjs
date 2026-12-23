// Node's structured reporter is a test dependency port, never a sync implementation.
// Why a case failed (its error, the child's stdout and stderr) is kept, bounded
// together to DIAGNOSTIC_LIMIT characters, errors first as they arrive:
// the runner writes it, redacted, to a file beside the receipt, never into it.
const DIAGNOSTIC_LIMIT = 64_000;
const failure = error => { const cause = error?.cause ?? error; return String(cause?.stack ?? cause?.message ?? cause).slice(0, 8_000); };
export default async function* report(source) {
  const cases = [], supplemental = [], passedLogCases = [], completionMarkers = [], stdout = [], stderr = [];
  let skipped = 0, todo = 0, failures = 0, diagnostics = 0;
  const budget = text => { const part = text.slice(0, Math.max(0, DIAGNOSTIC_LIMIT - diagnostics)); diagnostics += part.length; return part; };
  const keep = (lines, text) => { const part = budget(text); if (part) lines.push(part); };
  for await (const event of source) {
    const data = event.data ?? {};
    if (["test:pass", "test:fail"].includes(event.type)) {
      const skip = Boolean(data.skip), pending = Boolean(data.todo);
      skipped += Number(skip); todo += Number(pending); failures += Number(event.type === "test:fail");
      cases.push({ name: typeof data.name === "string" ? data.name.slice(0, 256) : "invalid-name", status: event.type === "test:pass" ? "passed" : "failed", skipped: Number(skip), todo: Number(pending),
        ...(event.type === "test:fail" ? { error: budget(failure(data.details?.error)) || "[diagnostic limit reached]" } : {}) });
    }
    if (event.type === "test:stderr" && typeof data.message === "string") keep(stderr, data.message);
    if (event.type === "test:stdout" && typeof data.message === "string") keep(stdout, data.message);
    if (event.type === "test:stdout" && typeof data.message === "string") {
      for (const line of data.message.split("\n")) {
        if (/^SYNC_CONFORMANCE_COMPLETE:[a-z0-9/_.:-]{1,199}$/.test(line.trim())) completionMarkers.push(line.trim());
        const label = /^(?:PASS (.+)|Reference[^]*?: (.+): PASS)$/.exec(line.trim()); if (label) passedLogCases.push(label[1] ?? label[2]);
        try { const value = JSON.parse(line); if (value?.schemaVersion === 1 && value.suite === "reference-cross-account") supplemental.push(value); } catch { /* Unstructured diagnostics are not proof. */ }
      }
    }
  }
  yield `${JSON.stringify({ schemaVersion: 1, kind: "sync-conformance-node-result", cases, skipped, todo, failures, supplemental, passedLogCases, completionMarkers, stdout: stdout.join(""), stderr: stderr.join("") })}\n`;
}
