// Sub-item 3c: a read-only Claude type's writes (STEP-3-PLAN §3 3c, §2 3c "policy/evaluate.ts: writeOutcome, for
// ctx.readOnly", §1 "Output routes"; DESIGN §3 "they write only their output artifacts", §6 Sandboxes and Read-only
// types; G11, G471, G472). The rest of the evaluator is evaluate.test.ts's; the shared rules P1–P10 are ctx.ts's.
//
// Seam: evaluate(call, ctx, approvals) as built (no new export). ctx.readOnly, ctx.backend and ctx.task.artifactDir
// (canonical) are what the new rule reads.
//
// Rules pinned here:
// W1  A read-only context whose type holds the called tool (`Write` or `Edit`; pi's `write`/`edit`, W6) may write a path
//     whose resolved real path (P1: ctx.realpath, relative paths joined to the worktree, kernel order) is inside
//     ctx.task.artifactDir: allow, with no ask and no approval consulted (§2 3c: "allowed (no ask)").
// W2  Anything else such a context writes is denied `write.read-only` (the reason unchanged, "a read-only type writes
//     no files"): the worktree, the exchange dir (not `write.exchange-dir`: that is the writable types' rule), another
//     task's artifact dir, a sibling dir sharing the artifact dir's prefix, home, a writable home bind, outside, and
//     every path that resolves outside the artifact dir through a symlink under it, a dangling symlink under it, or
//     `..`. Approvals change none of these (a read-only type never asks).
// W3  The invariants run first (§2 3c: "The invariants (.gitignore) still run first"): a `.gitignore` inside the
//     artifact dir is `invariant.gitignore`.
// W4  A type without the tool is denied as today (`tool.not-among`), inside the artifact dir too; holding Write does
//     not admit Edit, nor the reverse.
// W5  `NotebookEdit` stays denied (`write.read-only`) even when the type holds it and the path is in the artifact dir
//     (G472: "NotebookEdit is never allowed").
// W6  D-P19(1): an ESA type follows its read_only as a Claude one does: read-only, its `write`/`edit` (pi's names) is
//     allowed strictly inside its artifact dir and denied `write.read-only` elsewhere (a link out included; `bash` stays
//     the diagnostics set); writable, its artifact-dir write is allowed as before.
// W7  Stopping (`stop.handoff-only`) still wins first. NEW for read-only types (today `write.read-only` fires before
//     any path is looked at): the path is resolved before the write rule, so a resolution failure gets its own,
//     more specific rule (`path.unresolved` for a symlink loop, `path.malformed`, `path.none`, `call.malformed`).
//     Orchestrator ruling (3c test review, 2026-11-05): the path.* rules stand for read-only types.
// W8  G515 (orchestrator ruling, 3c test review): the allow is for Write and Edit by name. A type holding MultiEdit
//     (no tool of that name in 2.1.318; classify still maps the name) gets `write.read-only` in the artifact dir too.
//
// Fixture: ctx.ts's policy tree (one per file) plus, laid here under its artifact dir: links out (a file, a dir, the
// worktree, the exchange dir, a dangling one), a link that stays inside, a loop; another task's artifact dir; a
// sibling dir sharing the prefix (`artifacts-evil`).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentType } from '../../src/config/types.ts';
import { evaluate, type Verdict } from '../../src/policy/evaluate.ts';
import { agentType, assertLabelled, call, fakeApprovals, makeCtx, policyTree, yesApprovals, type CtxOptions } from './ctx.ts';

const t = policyTree();
const A = t.artifacts;
const otherTask = join(t.root, 'tasks-other', 'artifacts');
const evil = `${A}-evil`;
mkdirSync(otherTask, { recursive: true });
writeFileSync(join(otherTask, 'card-0.md'), 'theirs\n');
mkdirSync(evil, { recursive: true });
symlinkSync(join(t.outside, 'secret.txt'), join(A, 'leak.md'));
symlinkSync(t.outside, join(A, 'out'));
symlinkSync(t.worktree, join(A, 'wt'));
symlinkSync(t.exchange, join(A, 'ex'));
symlinkSync(otherTask, join(A, 'theirs'));
symlinkSync(join(t.outside, 'nope.md'), join(A, 'dangling.md'));
symlinkSync('notes.md', join(A, 'self.md'));
symlinkSync('loopB', join(A, 'loopA'));
symlinkSync('loopA', join(A, 'loopB'));

const judge = agentType('judge');                                     // claude, read-only; Read, Grep, Glob
const withTools = (...tools: string[]): AgentType => ({ ...judge, name: `writer-${tools.join('-')}`, tools: [...judge.tools, ...tools] });
const writer = withTools('Write', 'Edit');
const writeOnly = withTools('Write');
const editOnly = withTools('Edit');
const notebook = withTools('Write', 'Edit', 'NotebookEdit');
const implementer = agentType('implementer');                         // esa, writable

const W = (file_path: string) => call('Write', { file_path, content: 'x' });
const E = (file_path: string) => call('Edit', { file_path, old_string: 'notes', new_string: 'n' });

function verdict(type: AgentType, c: ReturnType<typeof call>, o: CtxOptions = {}, approvals = fakeApprovals()): Verdict {
  const ctx = makeCtx(type, o);
  assert.equal(ctx.backend === 'claude' ? ctx.readOnly : true, true, 'claude contexts here are read-only (G11)');
  return assertLabelled(evaluate(c, ctx, approvals));
}
const ruleOf = (v: Verdict): string | undefined => (v.v === 'allow' ? undefined : v.rule);

describe('W1 inside the artifact dir: allowed, no ask', () => {
  const inside: [string, string][] = [
    ['a new file', join(A, 'cards.json')],
    ['an existing file', join(A, 'notes.md')],
    ['a new file under missing subdirs', join(A, 'sub/deep/card-0.md')],
    ['`.` in the path', `${A}/./card-1.md`],
    ['`..` that stays inside', `${A}/sub/../card-2.md`],
    ['a link under the dir that stays inside', join(A, 'self.md')],
    ['a relative path resolving into it (joined to the worktree)', '../artifacts/spec.md'],
  ];
  for (const [label, p] of inside) {
    it(`Write: ${label}`, () => {
      const a = fakeApprovals();
      assert.deepEqual(verdict(writer, W(p), {}, a), { v: 'allow' });
      assert.deepEqual(a.grantedCalls, [], 'no grant consulted');
      assert.deepEqual(a.takeCalls, [], 'no replacement taken');
    });
  }
  it('Edit of an existing file', () => assert.deepEqual(verdict(writer, E(join(A, 'notes.md'))), { v: 'allow' }));
  it('a type holding Write only: Write', () => assert.deepEqual(verdict(writeOnly, W(join(A, 'cards.json'))), { v: 'allow' }));
  it('a type holding Edit only: Edit', () => assert.deepEqual(verdict(editOnly, E(join(A, 'notes.md'))), { v: 'allow' }));
  it('the mod-prefixed name is not a write tool: unchanged', () =>
    assert.equal(verdict(writer, call('mcp__fleet__Write', { file_path: join(A, 'x.md') })).v, 'deny'));
});

describe('W2 everywhere else: write.read-only, whatever the approvals', () => {
  const outsideRows: [string, string][] = [
    ['the worktree (relative)', 'src/a.ts'],
    ['the worktree (absolute)', join(t.worktree, 'src/new.ts')],
    ['executable config in the worktree', 'CLAUDE.md'],
    ['the exchange dir', join(t.exchange, 'report.txt')],
    ['a new file in the exchange dir', join(t.exchange, 'cards.json')],
    ['another task\'s artifact dir', join(otherTask, 'card-0.md')],
    ['a sibling dir sharing the prefix', join(evil, 'x.md')],
    ['outside every root', join(t.outside, 'secret.txt')],
    ['home', join(t.home, 'x')],
    ['a writable home bind (implementer\'s, not this type\'s)', join(t.home, '.cache/uv/x')],
    ['a file link under the dir pointing out', join(A, 'leak.md')],
    ['a dangling link under the dir pointing out', join(A, 'dangling.md')],
    ['through a dir link out', join(A, 'out', 'secret.txt')],
    ['through a dir link out, a new file', join(A, 'out', 'new.txt')],
    ['through a link to the worktree', join(A, 'wt', 'src', 'a.ts')],
    ['through a link to the exchange dir', join(A, 'ex', 'report.txt')],
    ['through a link to another task\'s dir', join(A, 'theirs', 'card-0.md')],
    ['`..` out of the dir', `${A}/../outside/secret.txt`],
    ['`..` out of the dir into the exchange dir', `${A}/../exchange/report.txt`],
    // Kernel order: `out` resolves to <root>/outside first, so `..` lands in <root>, then the exchange dir. Lexically
    // it would be <A>/exchange/report.txt, inside the artifact dir: a lexical check would allow it.
    ['`..` after a link (kernel order, not lexical)', `${A}/out/../exchange/report.txt`],
    ['the worktree via a worktree link out', join(t.worktree, 'escape', 'secret.txt')],
    ['the root holding the dir', join(t.root, 'x.md')],
  ];
  for (const [label, p] of outsideRows) {
    it(`Write: ${label}`, () => {
      const v = verdict(writer, W(p), {}, yesApprovals());
      assert.equal(v.v, 'deny', `${p}: ${JSON.stringify(v)}`);
      assert.equal(ruleOf(v), 'write.read-only', `${p}: ${JSON.stringify(v)}`);
    });
    it(`Edit: ${label}`, () => {
      const v = verdict(writer, E(p), {}, yesApprovals());
      assert.equal(ruleOf(v), 'write.read-only', `${p}: ${JSON.stringify(v)}`);
    });
  }
});

describe('W3 the invariants first', () => {
  it('a .gitignore in the artifact dir → invariant.gitignore', () =>
    assert.equal(ruleOf(verdict(writer, W(join(A, '.gitignore')))), 'invariant.gitignore'));
  it('a .gitignore under a subdir of the artifact dir → invariant.gitignore', () =>
    assert.equal(ruleOf(verdict(writer, W(join(A, 'sub', '.gitignore')))), 'invariant.gitignore'));
  it('the worktree\'s .git → denied (an invariant or the read-only rule)', () => {
    const v = verdict(writer, W(join(t.worktree, '.git')));
    assert.ok(['invariant.git-dir', 'write.read-only'].includes(ruleOf(v) ?? ''), JSON.stringify(v));
  });
});

describe('W4 a type without the tool: as today', () => {
  it('judge (no Write) Write in the artifact dir → tool.not-among', () =>
    assert.equal(ruleOf(verdict(judge, W(join(A, 'cards.json')))), 'tool.not-among'));
  it('a Write-only type\'s Edit in the artifact dir → tool.not-among', () =>
    assert.equal(ruleOf(verdict(writeOnly, E(join(A, 'notes.md')))), 'tool.not-among'));
  it('an Edit-only type\'s Write in the artifact dir → tool.not-among', () =>
    assert.equal(ruleOf(verdict(editOnly, W(join(A, 'cards.json')))), 'tool.not-among'));
});

describe('W5 NotebookEdit stays denied', () => {
  it('held, in the artifact dir → write.read-only', () =>
    assert.equal(ruleOf(verdict(notebook, call('NotebookEdit', { notebook_path: join(A, 'nb.ipynb'), new_source: '' }), {}, yesApprovals())), 'write.read-only'));
  it('control: the same type\'s Write there is allowed', () =>
    assert.deepEqual(verdict(notebook, W(join(A, 'nb.ipynb'))), { v: 'allow' }));
});

describe('W8 MultiEdit is not Edit (G515)', () => {
  const multi = withTools('Write', 'Edit', 'MultiEdit');
  it('held, in the artifact dir → write.read-only, whatever the approvals', () =>
    assert.equal(ruleOf(verdict(multi, call('MultiEdit', { file_path: join(A, 'notes.md'), edits: [] }), {}, yesApprovals())), 'write.read-only'));
  it('control: the same type\'s Edit of the same file is allowed', () =>
    assert.deepEqual(verdict(multi, E(join(A, 'notes.md'))), { v: 'allow' }));
});

describe('W6 ESA types follow read_only (D-P19(1))', () => {
  const scout: AgentType = { ...implementer, name: 'scout-local', read_only: true };
  it('a read-only pi type\'s write in its artifact dir → allow', () =>
    assert.deepEqual(verdict(scout, call('write', { path: join(A, 'x.md'), content: 'x' })), { v: 'allow' }));
  it('a read-only pi type\'s edit in its artifact dir → allow', () =>
    assert.deepEqual(verdict(scout, call('edit', { path: join(A, 'notes.md'), edits: [] })), { v: 'allow' }));
  it('a read-only pi type\'s write in the worktree → write.read-only, whatever the approvals', () =>
    assert.equal(ruleOf(verdict(scout, call('write', { path: join(t.worktree, 'x.md'), content: 'x' }), {}, yesApprovals())), 'write.read-only'));
  it('a read-only pi type\'s write through a link out of the dir → write.read-only', () =>
    assert.equal(ruleOf(verdict(scout, call('write', { path: join(A, 'leak.md'), content: 'x' }))), 'write.read-only'));
  it('a read-only pi type\'s bash outside the diagnostics set → bash.read-only-diagnostics', () =>
    assert.equal(ruleOf(verdict(scout, call('bash', { command: 'npm test' }))), 'bash.read-only-diagnostics'));
  it('a writable pi type\'s write in its artifact dir → allow (as before)', () =>
    assert.deepEqual(verdict(implementer, call('write', { path: join(A, 'x.md'), content: 'x' })), { v: 'allow' }));
  it('a writable pi type\'s write through a link out of the dir is not an artifact-dir write', () =>
    assert.equal(verdict(implementer, call('write', { path: join(A, 'leak.md'), content: 'x' })).v, 'deny'));
});

describe('W7 earlier checks still win', () => {
  it('stopping: a Write in the artifact dir → stop.handoff-only', () =>
    assert.equal(ruleOf(verdict(writer, W(join(A, 'cards.json')), { stopping: true })), 'stop.handoff-only'));
  it('a link loop under the dir → path.unresolved', () =>
    assert.equal(ruleOf(verdict(writer, W(join(A, 'loopA')))), 'path.unresolved'));
  for (const p of [`~/x.md`, ` ${A}/x.md`, `file://${A}/x.md`, `${A}/x\0.md`]) {
    it(`a malformed path ${JSON.stringify(p)} → path.malformed`, () =>
      assert.equal(ruleOf(verdict(writer, W(p))), 'path.malformed'));
  }
  it('no path → path.none', () => assert.equal(ruleOf(verdict(writer, call('Write', { content: 'x' }))), 'path.none'));
  it('a path that is not a string → call.malformed', () =>
    assert.equal(ruleOf(verdict(writer, call('Write', { file_path: 7, content: 'x' }))), 'call.malformed'));
});

// Added by 3c's implementer (orchestrator ruling amending G527, 2026-11-05): a Claude producer's Write or Edit of
// `<artifactDir>/<o>.json` for one of its task's NON-list outputs is denied at the call, `gate.out-artifact`
// (ctx.task.outArtifacts); a list output's file is allowed.
describe('G527 at write time: no <o>.json for a non-list output', () => {
  const withOuts = (outArtifacts: string[]) => {
    const ctx = makeCtx(writer);
    return { ...ctx, task: { ...ctx.task, outArtifacts } };
  };
  const rule = (c: ReturnType<typeof call>, outs: string[]) => ruleOf(assertLabelled(evaluate(c, withOuts(outs), yesApprovals())));
  it('Write fact-sheet.json on a fact-sheet task → gate.out-artifact', () =>
    assert.equal(rule(W(join(A, 'fact-sheet.json')), ['fact-sheet']), 'gate.out-artifact'));
  it('Edit spec.json on a task with cards[] and spec → gate.out-artifact', () =>
    assert.equal(rule(E(join(A, 'spec.json')), ['cards[]', 'spec']), 'gate.out-artifact'));
  it('through `..` that stays inside → gate.out-artifact', () =>
    assert.equal(rule(W(`${A}/sub/../fact-sheet.json`), ['fact-sheet']), 'gate.out-artifact'));
  it('control: cards.json on a cards[] task → allow', () =>
    assert.equal(rule(W(join(A, 'cards.json')), ['cards[]']), undefined));
  it('control: fact-sheet.md on a fact-sheet task → allow', () =>
    assert.equal(rule(W(join(A, 'fact-sheet.md')), ['fact-sheet']), undefined));
  it('control: fact-sheet.json under a subdir → allow (not the output\'s file)', () =>
    assert.equal(rule(W(join(A, 'sub', 'fact-sheet.json')), ['fact-sheet']), undefined));
  // D-P19(5), owner 2026-11-11: the same refusal at the call for every backend, a writable type's included.
  const esaRule = (c: ReturnType<typeof call>, outs: string[]) => {
    const ctx = makeCtx(implementer);
    return ruleOf(assertLabelled(evaluate(c, { ...ctx, task: { ...ctx.task, outArtifacts: outs } }, yesApprovals())));
  };
  it('a writable pi type: write fact-sheet.json on a fact-sheet task → gate.out-artifact', () =>
    assert.equal(esaRule(call('write', { path: join(A, 'fact-sheet.json'), content: 'x' }), ['fact-sheet']), 'gate.out-artifact'));
  it('a writable pi type: control, fact-sheet.md → allow', () =>
    assert.equal(esaRule(call('write', { path: join(A, 'fact-sheet.md'), content: 'x' }), ['fact-sheet']), undefined));
});
