// src/policy/classify.ts: classify(call, backend): Classified (STEP-1-PLAN §2.5, §3 5a).
//
// Shape pinned here (the plan says only "file-read | file-write | bash | mcp | fleet | ask |
// other, with paths"):
//   { kind: 'file-read', paths: string[], patterns: string[] }
//   { kind: 'file-write', paths: string[] }
//   { kind: 'bash', command: string }
//   { kind: 'mcp', server: string, tool: string }
//   { kind: 'fleet' } | { kind: 'ask' } | { kind: 'other' }
// `paths` are exactly as the input gives them (classify knows no worktree; evaluate
// resolves them). A search tool with no `path` searches the worktree: paths ['.'].
// `patterns` are the path-like glob patterns (Glob's and find's `pattern`); Grep's and
// grep's `pattern` is a regex, not a path, so it is not one.
// Names are per backend: Claude's names on 'claude', pi's on 'esa'; the other set is
// 'other'. `mcp__*` classifies on both. The fleet tools are a closed set per backend
// (DESIGN §10): on 'claude' the agent-role stubs `fleet_handoff`, `fleet_ask`,
// `fleet_verdict`, `fleet_answer`, `fleet_escalate` and the mod's git tools
// `fleet_git_{log,diff,show,status}`; on 'esa' the result tools `fleet_handoff`,
// `fleet_escalate`, `fleet_verdict`, `fleet_answer` (D-P19(2)) and ESA's `ask_parent`. `fleet_ask`
// and `ask_parent` are 'ask', the rest 'fleet' (whether a type may call one is evaluate's: its `tools`). The chat's own
// tools (`fleet_assign`, `fleet_status`, ...) and any other `fleet_*` name are 'other'.
// Tool membership (not in the type's tools → deny) is evaluate's; see evaluate.test.ts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classify, fleetToolName } from '../../src/policy/classify.ts';
import type { Backend } from '../../src/config/types.ts';
import { call } from './ctx.ts';

type Loose = Record<string, unknown>;
const cls = (backend: Backend, tool: string, input: Loose = {}): Loose =>
  classify(call(tool, input), backend) as unknown as Loose;

/** Compare only the fields the expectation names. */
function expectFields(actual: Loose, expected: Loose): void {
  const picked: Loose = {};
  for (const k of Object.keys(expected)) picked[k] = actual[k];
  assert.deepEqual(picked, expected);
}

describe('classify: Claude names', () => {
  const rows: [string, Loose, Loose][] = [
    ['Read', { file_path: 'src/a.ts' }, { kind: 'file-read', paths: ['src/a.ts'] }],
    ['Read', { file_path: '/abs/x.ts', offset: 3 }, { kind: 'file-read', paths: ['/abs/x.ts'] }],
    ['Write', { file_path: 'src/b.ts', content: 'x' }, { kind: 'file-write', paths: ['src/b.ts'] }],
    ['Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }, { kind: 'file-write', paths: ['src/a.ts'] }],
    ['MultiEdit', { file_path: 'src/a.ts', edits: [] }, { kind: 'file-write', paths: ['src/a.ts'] }],
    ['NotebookEdit', { notebook_path: 'nb.ipynb', new_source: '' }, { kind: 'file-write', paths: ['nb.ipynb'] }],
    ['Glob', { pattern: '**/*.ts' }, { kind: 'file-read', paths: ['.'], patterns: ['**/*.ts'] }],
    ['Glob', { pattern: '*.ts', path: 'src' }, { kind: 'file-read', paths: ['src'], patterns: ['*.ts'] }],
    ['Grep', { pattern: 'foo' }, { kind: 'file-read', paths: ['.'], patterns: [] }],
    ['Grep', { pattern: '..', path: 'src', glob: '*.ts' }, { kind: 'file-read', paths: ['src'], patterns: [] }],
    ['Bash', { command: 'npm test' }, { kind: 'bash', command: 'npm test' }],
    ['mcp__github__get_issue', { n: 1 }, { kind: 'mcp', server: 'github', tool: 'get_issue' }],
    ['mcp__my_srv__list_open_prs', {}, { kind: 'mcp', server: 'my_srv', tool: 'list_open_prs' }],
    ['fleet_handoff', { summary: 's' }, { kind: 'fleet' }],
    ['fleet_verdict', {}, { kind: 'fleet' }],
    ['fleet_answer', {}, { kind: 'fleet' }],
    ['fleet_escalate', {}, { kind: 'fleet' }],
    ['fleet_ask', { question: 'q' }, { kind: 'ask' }],
    ['fleet_git_log', { args: [] }, { kind: 'fleet' }],
    ['fleet_git_diff', {}, { kind: 'fleet' }],
    ['fleet_git_show', {}, { kind: 'fleet' }],
    ['fleet_git_status', {}, { kind: 'fleet' }],
  ];
  for (const [tool, input, expected] of rows) {
    it(`${tool} ${JSON.stringify(input)} → ${JSON.stringify(expected)}`, () => {
      expectFields(cls('claude', tool, input), expected);
    });
  }
});

describe('classify: pi names', () => {
  const rows: [string, Loose, Loose][] = [
    ['read', { path: 'src/a.ts' }, { kind: 'file-read', paths: ['src/a.ts'] }],
    ['write', { path: 'src/b.ts', content: 'x' }, { kind: 'file-write', paths: ['src/b.ts'] }],
    ['edit', { path: 'src/a.ts', oldText: 'a', newText: 'b' }, { kind: 'file-write', paths: ['src/a.ts'] }],
    ['edit', { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] }, { kind: 'file-write', paths: ['src/a.ts'] }],
    ['grep', { pattern: 'x' }, { kind: 'file-read', paths: ['.'], patterns: [] }],
    ['grep', { pattern: 'x', path: 'sub', glob: '*.ts' }, { kind: 'file-read', paths: ['sub'], patterns: [] }],
    ['find', { pattern: '*.ts' }, { kind: 'file-read', paths: ['.'], patterns: ['*.ts'] }],
    ['find', { pattern: '*.ts', path: 'src' }, { kind: 'file-read', paths: ['src'], patterns: ['*.ts'] }],
    ['ls', {}, { kind: 'file-read', paths: ['.'] }],
    ['ls', { path: 'sub' }, { kind: 'file-read', paths: ['sub'] }],
    ['bash', { command: 'ls -la', timeout: 10 }, { kind: 'bash', command: 'ls -la' }],
    ['ask_parent', { question: 'q' }, { kind: 'ask' }],
    ['fleet_handoff', { summary: 's' }, { kind: 'fleet' }],
    ['fleet_escalate', { reason: 'r' }, { kind: 'fleet' }],
    ['fleet_verdict', { decision: 'accept' }, { kind: 'fleet' }],
    ['fleet_answer', { answer: 'a' }, { kind: 'fleet' }],
    ['mcp__github__get_issue', {}, { kind: 'mcp', server: 'github', tool: 'get_issue' }],
  ];
  for (const [tool, input, expected] of rows) {
    it(`${tool} ${JSON.stringify(input)} → ${JSON.stringify(expected)}`, () => {
      expectFields(cls('esa', tool, input), expected);
    });
  }
});

describe('classify: a path or pattern present but not a string → malformed', () => {
  const rows: [Backend, string, Loose][] = [
    ['esa', 'find', { pattern: '*', path: 42 }],
    ['esa', 'find', { pattern: 42 }],
    ['esa', 'grep', { pattern: 'x', path: {} }],
    ['esa', 'ls', { path: null }],
    ['esa', 'read', { path: 42 }],
    ['esa', 'write', { path: ['a'], content: 'x' }],
    ['claude', 'Glob', { pattern: '*', path: 42 }],
    ['claude', 'Glob', { pattern: 42 }],
    ['claude', 'Grep', { pattern: 'x', path: {} }],
    ['claude', 'Read', { file_path: 7 }],
    ['claude', 'NotebookEdit', { notebook_path: false }],
  ];
  for (const [backend, tool, input] of rows) {
    it(`${backend} ${tool} ${JSON.stringify(input)} → malformed`, () => expectFields(cls(backend, tool, input), { kind: 'malformed' }));
  }
});

describe('classify: unknown tools and the wrong backend → other', () => {
  const rows: [Backend, string][] = [
    ['claude', 'Agent'],
    ['claude', 'SendMessage'],
    ['claude', 'WebFetch'],
    ['claude', 'AskUserQuestion'],
    ['claude', 'ExitPlanMode'],
    ['claude', 'TodoWrite'],
    ['claude', 'read'],
    ['claude', 'bash'],
    ['claude', 'ASK_PARENT'],
    ['esa', 'Read'],
    ['esa', 'Bash'],
    ['esa', 'Write'],
    ['esa', 'Glob'],
    ['esa', 'subagent'],
    ['esa', ''],
    // fleet_* is a closed set: the chat's tools, unknown names and the other backend's are not in it
    ['claude', 'fleet_assign'],
    ['claude', 'fleet_status'],
    ['claude', 'fleet_result'],
    ['claude', 'fleet_cancel'],
    ['claude', 'fleet_retry'],
    ['claude', 'fleet_unseen'],
    ['claude', 'fleet_approve'],
    ['claude', 'fleet_git_push'],
    ['claude', 'fleet_handoff_x'],
    ['claude', 'fleet_'],
    ['claude', 'ask_parent'],
    ['esa', 'fleet_ask'],
    ['esa', 'fleet_git_log'],
    ['esa', 'fleet_assign'],
  ];
  for (const [backend, tool] of rows) {
    it(`${backend} ${JSON.stringify(tool)} → other`, () => {
      expectFields(cls(backend, tool, { path: 'x', file_path: 'x', command: 'ls' }), { kind: 'other' });
    });
  }
});

// ---------------------------------------------------------------------------------------
// 4d (STEP-2-PLAN §3 Item 4 "4d"; STEP-4-PLAN G61 as amended by G433; DESIGN §10): the mod lists the agent role's
// tools as `mcp__fleet__<name>`. Pinned here:
//   fleetToolName(tool, backend): string | null
//     'claude': `mcp__fleet__<x>` → <x> when <x> is one of the closed claude set (fleet_handoff, fleet_ask,
//               fleet_verdict, fleet_answer, fleet_escalate, fleet_git_{log,diff,show,status}); any other
//               `mcp__fleet__<x>` → null (the gate denies it `fleet.unknown-tool`). The prefix is removed once,
//               exactly, case-sensitively; a bare name and any other name come back unchanged.
//     'esa':    every name unchanged (the prefix means nothing there: an MCP name as today).
//   classify on 'claude' applies the same mapping: a known prefixed name classifies as its bare name; an unknown
//   one is 'other' (never 'mcp', so a type's `mcp` list cannot turn it into an ask). On 'esa' it is 'mcp' as today.

const CLAUDE_SET = ['fleet_handoff', 'fleet_ask', 'fleet_verdict', 'fleet_answer', 'fleet_escalate',
  'fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status'];

describe('fleetToolName: claude strips mcp__fleet__ for the closed set', () => {
  for (const name of CLAUDE_SET) {
    it(`claude mcp__fleet__${name} → ${name}`, () => assert.equal(fleetToolName(`mcp__fleet__${name}`, 'claude'), name));
  }
});

describe('fleetToolName: claude, an mcp__fleet__ name outside the set → null', () => {
  const rows = [
    'mcp__fleet__fleet_bogus',
    'mcp__fleet__fleet_assign',          // the chat's tool, not the agent role's
    'mcp__fleet__fleet_status',
    'mcp__fleet__fleet_git_push',
    'mcp__fleet__ask_parent',            // ESA's ask, not claude's
    'mcp__fleet__Read',                  // must never become a built-in
    'mcp__fleet__Bash',
    'mcp__fleet__',
    'mcp__fleet__FLEET_VERDICT',
    'mcp__fleet__fleet_verdict ',
    'mcp__fleet__mcp__fleet__fleet_verdict',   // stripped once, not repeatedly
    'mcp__fleet__fleet_verdict__x',
  ];
  for (const tool of rows) {
    it(`claude ${JSON.stringify(tool)} → null`, () => assert.equal(fleetToolName(tool, 'claude'), null));
  }
});

describe('fleetToolName: anything else is unchanged', () => {
  const rows: [Backend, string][] = [
    ['claude', 'fleet_verdict'],
    ['claude', 'Read'],
    ['claude', 'mcp__github__get_issue'],
    ['claude', 'mcp__Fleet__fleet_verdict'],
    ['claude', 'mcp__fleetx__fleet_verdict'],
    ['claude', 'mcp_fleet__fleet_verdict'],
    ['claude', 'xmcp__fleet__fleet_verdict'],
    ['claude', ''],
    ['esa', 'mcp__fleet__fleet_handoff'],
    ['esa', 'mcp__fleet__fleet_verdict'],
    ['esa', 'mcp__fleet__fleet_bogus'],
    ['esa', 'mcp__fleet__read'],
    ['esa', 'fleet_handoff'],
    ['esa', 'read'],
  ];
  for (const [backend, tool] of rows) {
    it(`${backend} ${JSON.stringify(tool)} → unchanged`, () => assert.equal(fleetToolName(tool, backend), tool));
  }
});

describe('classify: claude mcp__fleet__ names classify as their bare names', () => {
  const rows: [string, Loose][] = [
    ['mcp__fleet__fleet_handoff', { kind: 'fleet' }],
    ['mcp__fleet__fleet_verdict', { kind: 'fleet' }],
    ['mcp__fleet__fleet_answer', { kind: 'fleet' }],
    ['mcp__fleet__fleet_escalate', { kind: 'fleet' }],
    ['mcp__fleet__fleet_ask', { kind: 'ask' }],
    ['mcp__fleet__fleet_git_log', { kind: 'fleet' }],
    ['mcp__fleet__fleet_git_diff', { kind: 'fleet' }],
    ['mcp__fleet__fleet_git_show', { kind: 'fleet' }],
    ['mcp__fleet__fleet_git_status', { kind: 'fleet' }],
    // unknown: 'other', never 'mcp' and never the built-in it names
    ['mcp__fleet__fleet_bogus', { kind: 'other' }],
    ['mcp__fleet__fleet_assign', { kind: 'other' }],
    ['mcp__fleet__ask_parent', { kind: 'other' }],
    ['mcp__fleet__Read', { kind: 'other' }],
    ['mcp__fleet__Bash', { kind: 'other' }],
    ['mcp__fleet__', { kind: 'other' }],
    ['mcp__fleet__mcp__fleet__fleet_verdict', { kind: 'other' }],
  ];
  for (const [tool, expected] of rows) {
    it(`claude ${tool} → ${JSON.stringify(expected)}`, () => {
      expectFields(cls('claude', tool, { file_path: 'x', path: 'x', command: 'ls' }), expected);
    });
  }
  it('another server is still mcp on claude', () => {
    expectFields(cls('claude', 'mcp__Fleet__fleet_verdict'), { kind: 'mcp', server: 'Fleet', tool: 'fleet_verdict' });
  });
});

describe('classify: esa mcp__fleet__ names are MCP names, as today', () => {
  const rows = ['fleet_handoff', 'fleet_escalate', 'fleet_verdict', 'fleet_bogus', 'read'];
  for (const name of rows) {
    it(`esa mcp__fleet__${name} → mcp fleet/${name}`, () => {
      expectFields(cls('esa', `mcp__fleet__${name}`, { path: 'x' }), { kind: 'mcp', server: 'fleet', tool: name });
    });
  }
});
