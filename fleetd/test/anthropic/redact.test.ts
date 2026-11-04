// Sub-item 4b: the redaction helper (src/anthropic/redact.ts). STEP-2-PLAN §3 Item 4 → 4b; G453; DESIGN §11a ("It must
// appear nowhere in stream-json, the transcript under the config dir, or fleetd's logs"). Every Anthropic log line,
// malformed stream line and error text passes through it before it is written.
//
// Rules:
//   R1 redact(text, secrets) replaces every occurrence of every non-empty secret with REDACTED ("[REDACTED]").
//   R2 Longer secrets are cut first, so a secret that contains another is cut whole.
//   R3 Whatever `secrets` holds, every `sk-ant-` token shape (/sk-ant-[A-Za-z0-9_-]{8,}/) is cut too.
//   R4 Secrets are literal strings (no regex meaning); empty secrets are ignored; text with no secret is unchanged.
//   R5 secretForms(token) = the token, its JSON-string escape (JSON.stringify(token) without the quotes), its URL
//      encoding (encodeURIComponent), its base64, and the three base64 ALIGNMENT VARIANTS (the orchestrator's ruling):
//      for k = 0, 1, 2, the characters of base64(k zero bytes + token) that depend on the token's bytes alone, i.e.
//      base64(Buffer.concat([Buffer.alloc(k), token])).slice(ceil(8k / 6), floor(8(k + n) / 6)) with n the token's
//      byte length. So the token is cut from base64 of any text that contains it, wherever it starts. Deduplicated;
//      no empty string.
//   R6 redactValue(v, secrets) deep-copies a JSON-like value with R1–R3 applied to every string, keys included;
//      numbers, booleans and null are kept; the input is not modified.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { REDACTED, redact, redactValue, secretForms } from '../../src/anthropic/redact.ts';

const TOKEN = 'sk-ant-oat01-FAKE-test-token';

describe('R1–R4 redact', () => {
  const table: [string, string, string[], string][] = [
    ['R1 one occurrence', `token=${TOKEN};`, [TOKEN], `token=${REDACTED};`],
    ['R1 every occurrence', `${TOKEN} and ${TOKEN}`, [TOKEN], `${REDACTED} and ${REDACTED}`],
    ['R1 a non-sk-ant secret', 'pw hunter2hunter2 end', ['hunter2hunter2'], `pw ${REDACTED} end`],
    ['R1 several secrets', 'aaaaaaaa bbbbbbbb', ['aaaaaaaa', 'bbbbbbbb'], `${REDACTED} ${REDACTED}`],
    ['R2 longest first', 'xxabcdefghijklxx', ['abcdefgh', 'abcdefghijkl'], `xx${REDACTED}xx`],
    ['R3 the token shape with no secrets', `Authorization: Bearer ${TOKEN}`, [], `Authorization: Bearer ${REDACTED}`],
    ['R3 another sk-ant key', 'key sk-ant-api03-AbC_dEf-123456 end', [], `key ${REDACTED} end`],
    ['R3 a bare prefix is not a token', 'the sk-ant- prefix', [], 'the sk-ant- prefix'],
    ['R4 literal, not a regex', 'x a.b*c+d?(e) y a-b-c', ['a.b*c+d?(e)'], `x ${REDACTED} y a-b-c`],
    ['R4 empty secrets are ignored', 'plain text', ['', 'zzzzzzzz'], 'plain text'],
    ['R4 no secret, no change', 'nothing to see', [], 'nothing to see'],
    ['R1 inside a JSON string', JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } }), [TOKEN],
      JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: REDACTED } })],
  ];
  for (const [label, text, secrets, want] of table) {
    it(label, () => assert.equal(redact(text, secrets), want));
  }

  it('REDACTED is "[REDACTED]"', () => assert.equal(REDACTED, '[REDACTED]'));
});

describe('R5 secretForms', () => {
  /** R5's alignment variant k, computed independently of the implementation. */
  const variant = (t: string, k: number): string => {
    const n = Buffer.byteLength(t);
    return Buffer.concat([Buffer.alloc(k), Buffer.from(t)]).toString('base64').slice(Math.ceil((8 * k) / 6), Math.floor((8 * (k + n)) / 6));
  };

  it('a plain token: itself, its base64 and the three alignment variants (JSON and URL forms equal it, deduplicated)', () => {
    const f = secretForms(TOKEN);
    assert.ok(f.includes(TOKEN));
    assert.ok(f.includes(Buffer.from(TOKEN).toString('base64')));
    for (const k of [0, 1, 2]) assert.ok(f.includes(variant(TOKEN, k)), `variant ${k}`);
    assert.equal(new Set(f).size, f.length);
    assert.equal(f.length, 5);
  });

  it('base64 of text holding the token is cut, at every alignment', () => {
    const forms = secretForms(TOKEN);
    for (const prefix of ['', 'x', 'x:', 'xy:', 'Authorization: Bearer ']) {
      const b64 = Buffer.from(prefix + TOKEN + ' tail').toString('base64');
      const out = redact(b64, forms);
      assert.ok(out.includes(REDACTED), `${JSON.stringify(prefix)}: ${out}`);
      // What is left is the prefix's and the tail's own characters plus at most the boundary characters.
      const left = out.replace(REDACTED, '').length;
      const bound = Math.ceil(((prefix.length) * 8) / 6) + Math.ceil((' tail'.length * 8) / 6) + 4;
      assert.ok(left <= bound, `${JSON.stringify(prefix)}: ${left} > ${bound}`);
    }
  });

  it('base64("x:" + token) is cut', () => {
    const b64 = Buffer.from('x:' + TOKEN).toString('base64');
    const out = redact(b64, secretForms(TOKEN));
    assert.ok(out.includes(REDACTED), out);
    assert.ok(out.replace(REDACTED, '').length <= 4, out);
  });

  it('a token with characters JSON and URLs escape: all four forms', () => {
    const t = 'abc"def\\ghi/+=jk';
    const f = secretForms(t);
    for (const form of [t, JSON.stringify(t).slice(1, -1), encodeURIComponent(t), Buffer.from(t).toString('base64')]) {
      assert.ok(f.includes(form), form);
    }
    assert.ok(!f.includes(''));
  });

  it('redact with secretForms cuts the encoded forms', () => {
    const t = 'opaque"secret/value+1';
    const forms = secretForms(t);
    const text = `raw ${t} json ${JSON.stringify(t)} url ${encodeURIComponent(t)} b64 ${Buffer.from(t).toString('base64')}`;
    const out = redact(text, forms);
    for (const form of forms) assert.ok(!out.includes(form), form);
    assert.ok(out.startsWith('raw '));
  });
});

describe('R6 redactValue', () => {
  it('deep: strings, keys, arrays; other leaves kept; input untouched', () => {
    const input = { a: TOKEN, n: 3, b: true, z: null, list: [`x ${TOKEN}`, 4, { [TOKEN]: 'k' }], nested: { deep: { s: 'ok' } } };
    const before = JSON.stringify(input);
    const out = redactValue(input, [TOKEN]);
    assert.deepEqual(out, { a: REDACTED, n: 3, b: true, z: null, list: [`x ${REDACTED}`, 4, { [REDACTED]: 'k' }], nested: { deep: { s: 'ok' } } });
    assert.equal(JSON.stringify(input), before);
    assert.notEqual(out, input);
  });

  it('a bare string', () => assert.equal(redactValue(`t ${TOKEN}`, []), `t ${REDACTED}`));
});

describe('R6 redactValue at depth (added after the 4b implementation review)', () => {
  it('a depth-10,000 value is copied and redacted without overflowing the stack', () => {
    let v: unknown = `x ${TOKEN}`;
    for (let i = 0; i < 10_000; i++) v = i % 2 ? { k: v } : [v];
    let out = redactValue(v, [TOKEN]);
    for (let i = 9_999; i >= 0; i--) out = i % 2 ? (out as { k: unknown }).k : (out as unknown[])[0];
    assert.equal(out, `x ${REDACTED}`);
  });

  it('a "__proto__" key stays an own key', () => {
    const out = redactValue(JSON.parse('{"__proto__":{"a":1}}') as object, []);
    assert.ok(Object.prototype.hasOwnProperty.call(out, '__proto__'));
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
  });
});
