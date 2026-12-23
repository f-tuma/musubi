// Child output with every database URL, its password and the credential key
// removed, for the conformance runner and the node reporter (one copy).
// Output is always redacted before it is cut: a cut never leaves part of a
// secret behind.

// Keys whose values never leave the run: database URLs and the credential key.
const SECRET_KEYS = ["REFERENCE_DATABASE_URL", "DATABASE_URL", "REFERENCE_CREDENTIAL_KEY"];
// Shorter values are too common to replace (and too weak to be the secret).
const SHORTEST_SECRET = 4;

// Every printed form of a secret: as is, JSON-escaped (once and inside a JSON
// string printed again) and URL-encoded; a hex key also as upper and lower
// case hex, base64 and base64url of its bytes.
function secretForms(secret) {
  const json = JSON.stringify(secret).slice(1, -1), forms = [secret, json, JSON.stringify(json).slice(1, -1), encodeURIComponent(secret)];
  if (/^(?:[0-9a-f]{2})+$/i.test(secret)) { const bytes = Buffer.from(secret, "hex"); forms.push(secret.toLowerCase(), secret.toUpperCase(), bytes.toString("base64"), bytes.toString("base64url")); }
  return forms;
}
function urlPasswords(value) {
  let url; try { url = new URL(value); } catch { return []; /* A key, not a URL. */ }
  const raw = [url.password, ...url.searchParams.getAll("password")], decoded = raw.map(secret => { try { return decodeURIComponent(secret); } catch { return secret; } });
  return [...raw, ...decoded];
}
const replaceAll = (output, secrets, label) => { for (const secret of secrets) output = output.split(secret).join(label); return output; };
const usable = forms => [...new Set(forms)].filter(form => form.length >= SHORTEST_SECRET);

/** Where text that was cut before its end can safely stop: before its last
 * `longest` characters, which may hold the start of a secret whose rest was
 * never kept, and before any secret form that reaches into them. A form that
 * crosses that point lies wholly inside the text, so it is found. */
function safeEnd(text, forms) {
  const longest = Math.max(0, ...forms.map(form => form.length));
  let end = Math.max(0, text.length - longest), moved = true;
  while (moved) {
    moved = false;
    for (const form of forms) {
      for (let at = text.indexOf(form, Math.max(0, end - form.length + 1)); at !== -1 && at < end; at = text.indexOf(form, at + 1)) { end = at; moved = true; }
    }
  }
  return end;
}

/** `complete: false` marks text cut before its end (a child stopped while it
 * printed): it is first ended where no secret can be split, see safeEnd.
 * Order matters: whole values first, then any database URL (before a short
 * password such as "postgres" can break its scheme), then bare passwords. */
export function redactChildOutput(text, environments, { complete = true } = {}) {
  const values = environments.flatMap(env => SECRET_KEYS.map(key => [key, env?.[key]])).filter(([, value]) => typeof value === "string" && value.length >= SHORTEST_SECRET);
  const valueForms = values.map(([key, value]) => [key, usable(secretForms(value))]), passwordForms = usable(values.flatMap(([, value]) => urlPasswords(value).flatMap(secretForms)));
  let output = String(text);
  if (!complete) {
    output = output.slice(0, safeEnd(output, [...valueForms.flatMap(([, forms]) => forms), ...passwordForms]));
    // An inspected Buffer the cut left open: its bytes may be the key.
    output = output.replace(/<Buffer[^>]*$/i, "[buffer]");
  }
  for (const [key, forms] of valueForms) output = replaceAll(output, forms, `[${key}]`);
  output = output.replace(/<Buffer(?: [0-9a-f]{2})+(?: \.\.\. \d+ more bytes?)?>/gi, "[buffer]");
  output = output.replace(/\bpostgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[database-url]");
  return replaceAll(output, passwordForms, "[password]");
}
