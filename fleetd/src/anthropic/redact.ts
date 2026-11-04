// Sub-item 4b: the one redaction helper every Anthropic log line, malformed stream line and error text passes
// through before it is written anywhere (STEP-2-PLAN §3 Item 4 → 4b; G453). The contract is pinned by
// test/anthropic/redact.test.ts (its header lists the rules R1–R6). Stub: the implementer fills it in.

/** What a cut secret is replaced by. */
export const REDACTED = '[REDACTED]';

/** The forms a token may take in text: the token itself, its JSON-string escape, its URL encoding, its base64, and
 *  the three base64 alignment variants: for k = 0, 1, 2, base64(k zero bytes + token) sliced to the characters that
 *  depend on the token alone, `.slice(ceil(8k / 6), floor(8(k + n) / 6))` with n its byte length (so base64 of any
 *  text containing the token is cut, wherever the token starts). Deduplicated; empty strings dropped. */
export function secretForms(token: string): string[] {
  void token;
  throw new Error('not implemented');
}

/** Every occurrence of every non-empty secret replaced by REDACTED (longest secret first), then every remaining
 *  `sk-ant-` token shape (`/sk-ant-[A-Za-z0-9_-]{8,}/`) replaced too, whatever `secrets` holds. */
export function redact(text: string, secrets: readonly string[]): string {
  void text; void secrets;
  throw new Error('not implemented');
}

/** A deep copy of a JSON-like value with `redact` applied to every string, object keys included. Non-JSON leaves
 *  (numbers, booleans, null, undefined) are kept as they are. The input is not modified. */
export function redactValue<T>(value: T, secrets: readonly string[]): T {
  void value; void secrets;
  throw new Error('not implemented');
}
