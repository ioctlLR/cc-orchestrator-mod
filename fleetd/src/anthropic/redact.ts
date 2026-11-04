// Sub-item 4b: the one redaction helper every Anthropic log line, malformed stream line and error text passes
// through before it is written anywhere (STEP-2-PLAN §3 Item 4 → 4b; G453). The contract is pinned by
// test/anthropic/redact.test.ts (its header lists the rules R1–R6).

/** What a cut secret is replaced by. */
export const REDACTED = '[REDACTED]';

/** The `sk-ant-` token shape, cut whatever the secrets list holds (R3). */
const TOKEN_SHAPE = /sk-ant-[A-Za-z0-9_-]{8,}/g;

/** The forms a token may take in text: the token itself, its JSON-string escape, its URL encoding, its base64, and
 *  the three base64 alignment variants: for k = 0, 1, 2, base64(k zero bytes + token) sliced to the characters that
 *  depend on the token alone, `.slice(ceil(8k / 6), floor(8(k + n) / 6))` with n its byte length (so base64 of any
 *  text containing the token is cut, wherever the token starts). Deduplicated; empty strings dropped. */
export function secretForms(token: string): string[] {
  const bytes = Buffer.from(token, 'utf8');
  const n = bytes.length;
  const forms = [token, JSON.stringify(token).slice(1, -1), encodeURIComponent(token), bytes.toString('base64')];
  for (const k of [0, 1, 2]) {
    const b64 = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64');
    forms.push(b64.slice(Math.ceil((8 * k) / 6), Math.floor((8 * (k + n)) / 6)));
  }
  return [...new Set(forms)].filter((f) => f !== '');
}

/** Every occurrence of every non-empty secret replaced by REDACTED (longest secret first), then every remaining
 *  `sk-ant-` token shape (`/sk-ant-[A-Za-z0-9_-]{8,}/`) replaced too, whatever `secrets` holds. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  const ordered = [...new Set(secrets)].filter((s) => s !== '').sort((a, b) => b.length - a.length);
  for (const s of ordered) {
    if (out.includes(s)) out = out.split(s).join(REDACTED);
  }
  return out.replace(TOKEN_SHAPE, REDACTED);
}

/** A deep copy of a JSON-like value with `redact` applied to every string, object keys included. Non-JSON leaves
 *  (numbers, booleans, null, undefined) are kept as they are. The input is not modified. */
export function redactValue<T>(value: T, secrets: readonly string[]): T {
  // Iterative (an explicit stack), so a deeply nested value cannot overflow the call stack.
  const root: { v: unknown } = { v: undefined };
  const stack: { src: unknown; dst: object; key: string | number }[] = [{ src: value, dst: root, key: 'v' }];
  for (let job = stack.pop(); job !== undefined; job = stack.pop()) {
    const { src, dst, key } = job;
    let copy: unknown;
    if (typeof src === 'string') copy = redact(src, secrets);
    else if (Array.isArray(src)) {
      const arr: unknown[] = new Array<unknown>(src.length);
      for (let i = src.length - 1; i >= 0; i--) stack.push({ src: src[i], dst: arr, key: i });
      copy = arr;
    } else if (src !== null && typeof src === 'object') {
      const obj: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(src)) {
        const rk = redact(k, secrets);
        // defineProperty, not assignment, so a "__proto__" key from JSON.parse stays a plain own key.
        Object.defineProperty(obj, rk, { value: undefined, enumerable: true, writable: true, configurable: true });
        stack.push({ src: x, dst: obj, key: rk });
      }
      copy = obj;
    } else copy = src;
    Object.defineProperty(dst, key, { value: copy, enumerable: true, writable: true, configurable: true });
  }
  return root.v as T;
}
