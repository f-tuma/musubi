import assert from "node:assert/strict";
import { DavReadResponseError } from "./caldav_properties";
import { ProviderReadUnavailableError } from "./errors";
import { ReadAttemptInterrupted } from "./read_attempt";
import { claimFailureLevel, isPassingReadFailure, LASTING_READ_FAILURE_MS, noteReadFailure, noteReadSuccess } from "./read_failure";

const missing = () => new DavReadResponseError("http-status", { readKind: "discovery", httpStatus: 404 });
const idle = () => new ReadAttemptInterrupted("idle");
const fail = (workID: string, error: unknown, atMs: number) => { noteReadFailure(workID, error, atMs); return claimFailureLevel(error); };

assert.equal(missing().message, "The calendar server answered 404 when Musubi read the list of calendars.");
assert.equal(new DavReadResponseError("invalid-xml").message, "CalDAV property response is incomplete or ambiguous.");

for (const [name, passing] of [["missing", missing], ["idle", idle]] as const) {
  // A failure that passes is never an error.
  assert.equal(fail(name, passing(), 0), "warn", name);
  assert.equal(fail(name, passing(), LASTING_READ_FAILURE_MS - 1), "warn", name);
  noteReadSuccess(name);
  assert.equal(fail(name, passing(), LASTING_READ_FAILURE_MS), "warn", `${name}: a success starts the measure again`);
  // One that lasts is an error once, not with every retry.
  const lasting = passing();
  assert.equal(fail(name, lasting, 2 * LASTING_READ_FAILURE_MS), "error", name);
  assert.equal(claimFailureLevel(lasting), "warn", `${name}: a second record of the same failure`);
  assert.equal(fail(name, passing(), 3 * LASTING_READ_FAILURE_MS), "warn", `${name}: already reported`);
  // Each read is measured on its own.
  assert.equal(fail(`${name}-other`, passing(), 3 * LASTING_READ_FAILURE_MS), "warn", name);
}

for (const other of [new DavReadResponseError("http-status", { readKind: "discovery", httpStatus: 401 }),
  new DavReadResponseError("http-content-type", { readKind: "multiget", httpStatus: 207 }), new ReadAttemptInterrupted("lease-lost"), new Error("bug")]) {
  assert.equal(isPassingReadFailure(other), false);
  assert.equal(fail("other", other, 0), "error", "Any other failure is an error at once");
  assert.equal(claimFailureLevel(other), "warn", "and once");
}
assert.equal(fail("outage", new ProviderReadUnavailableError("the list of calendars", 503), 9 * LASTING_READ_FAILURE_MS), "warn");
for (const thrown of [undefined, null, "text"]) assert.equal(claimFailureLevel(thrown), "error");
console.log("read failure levels: PASS");
