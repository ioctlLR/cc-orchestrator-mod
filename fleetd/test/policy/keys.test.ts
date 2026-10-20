// src/policy/keys.ts (STEP-1-PLAN §2.5, §3 5a "keys", G14):
//   scopeKeyOf(call, cls): string   the key a task- or type-scope approval is stored under
//   inputKeyOf(call): string        "normalised input" for a replacement's one-shot approval
//
// Pinned here:
//   - inputKeyOf covers call.input only (the tool travels beside it in Approvals): canonical
//     JSON with no whitespace, object keys sorted at every depth, every string value
//     trimmed at both ends (inside arrays too), array order kept, keys not trimmed.
//   - scopeKeyOf for Bash (and pi's bash): the first segment's program (after assignments
//     and wrappers are stripped, bash.test.ts) plus its first word not starting with `-`,
//     joined by one space; the program alone when it has none. For MCP: `server:tool`.
//   - File-tool keys (`<tool>:<matched executable-config entry or directory>`) need the
//     context, so they are tested through evaluate's needs-human verdict in paths.test.ts
//     and evaluate.test.ts; scopeKeyOf is not called for them here. Likewise a grey Bash
//     verdict's key comes from the segment that matched the grey entry (ctx.ts P8), which
//     scopeKeyOf, knowing no grey list, cannot pick; its first-segment rule is for a call
//     with one segment of interest.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Backend } from '../../src/config/types.ts';
import { classify } from '../../src/policy/classify.ts';
import { inputKeyOf, scopeKeyOf } from '../../src/policy/keys.ts';
import { call } from './ctx.ts';

const scope = (backend: Backend, tool: string, input: Record<string, unknown>): string => {
  const c = call(tool, input);
  return scopeKeyOf(c, classify(c, backend));
};

describe('scopeKeyOf: Bash is program plus first non-option word', () => {
  const rows: [string, string][] = [
    ['npm install lodash', 'npm install'],
    ['cargo build --release', 'cargo build'],
    ['git status', 'git status'],
    ['npm --silent install x', 'npm install'],
    ['npm   install    x', 'npm install'],
    ['ls -la', 'ls'],
    ['ls', 'ls'],
    ['FOO=1 npm install', 'npm install'],
    ['env CI=1 nohup cargo build', 'cargo build'],
    ['npm install && npm test', 'npm install'],
    ['npm install; rm -rf x', 'npm install'],
    ['uv sync --frozen', 'uv sync'],
    ['  npm publish  ', 'npm publish'],
  ];
  for (const [command, key] of rows) {
    it(`Bash ${JSON.stringify(command)} → ${JSON.stringify(key)}`, () => assert.equal(scope('claude', 'Bash', { command }), key));
    it(`bash ${JSON.stringify(command)} → ${JSON.stringify(key)}`, () => assert.equal(scope('esa', 'bash', { command }), key));
  }
});

describe('scopeKeyOf: MCP is server:tool', () => {
  const rows: [string, string][] = [
    ['mcp__github__get_issue', 'github:get_issue'],
    ['mcp__my_srv__list_open_prs', 'my_srv:list_open_prs'],
  ];
  for (const [tool, key] of rows) {
    it(`${tool} → ${key}`, () => {
      assert.equal(scope('esa', tool, { n: 1 }), key);
      assert.equal(scope('claude', tool, {}), key);
    });
  }
});

describe('inputKeyOf: canonical JSON', () => {
  it('a simple input → sorted keys, no whitespace', () => {
    assert.equal(inputKeyOf(call('Bash', { timeout: 5, command: 'ls' })), '{"command":"ls","timeout":5}');
  });
  it('stable under key order at every depth', () => {
    const a = inputKeyOf(call('X', { b: 1, a: { d: [1, { z: 1, y: 2 }], c: true } }));
    const b = inputKeyOf(call('X', { a: { c: true, d: [1, { y: 2, z: 1 }] }, b: 1 }));
    assert.equal(a, b);
    assert.equal(a, '{"a":{"c":true,"d":[1,{"y":2,"z":1}]},"b":1}');
  });
  it('stable under whitespace at string ends, arrays included', () => {
    const a = inputKeyOf(call('Bash', { command: '  npm publish\n\t', args: [' x ', 'y'] }));
    const b = inputKeyOf(call('Bash', { command: 'npm publish', args: ['x', 'y '] }));
    assert.equal(a, b);
  });
  it('inner whitespace is significant', () => {
    assert.notEqual(inputKeyOf(call('Bash', { command: 'ls  -la' })), inputKeyOf(call('Bash', { command: 'ls -la' })));
  });
  it('array order is significant', () => {
    assert.notEqual(inputKeyOf(call('X', { a: [1, 2] })), inputKeyOf(call('X', { a: [2, 1] })));
  });
  it('different values differ; types are kept', () => {
    assert.notEqual(inputKeyOf(call('X', { a: 1 })), inputKeyOf(call('X', { a: '1' })));
    assert.notEqual(inputKeyOf(call('X', { a: 'x' })), inputKeyOf(call('X', { a: 'y' })));
    assert.notEqual(inputKeyOf(call('X', { a: null })), inputKeyOf(call('X', {})));
  });
  it('the input alone: the same input under another tool has the same key', () => {
    assert.equal(inputKeyOf(call('Write', { file_path: 'a' })), inputKeyOf(call('Edit', { file_path: 'a' })));
  });
  it('keys are not trimmed', () => {
    assert.notEqual(inputKeyOf(call('X', { ' a': 1 })), inputKeyOf(call('X', { a: 1 })));
  });
  it('an empty input', () => assert.equal(inputKeyOf(call('X', {})), '{}'));
});
