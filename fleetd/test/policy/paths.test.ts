// File-tool path policy (STEP-1-PLAN §3 5a "paths", "invariants", "executable config";
// DESIGN §6 Policy per agent type, §4 Commits and snapshots, §4 Bootstrap "Executable
// config", §4a; G16, G17), tested through evaluate on the fixture tree, plus the helpers of
// src/policy/paths.ts:
//
//   defaultRealpath(p: string): string
//       CallContext.realpath's default (§2.5): kernel-order resolution as ctx.ts's
//       fsRealpath (rule P1): nearest existing ancestor, dangling links followed, `..`
//       applied after the symlink before it; throws on a symlink loop.
//   staticPrefix(pattern: string): string
//       the leading `/`-separated components holding no glob metacharacter (`*?[{`),
//       joined with `/`; '' when the first component is a glob; '/' for `/**`; the whole
//       pattern when it has no glob.
//   matchExecutableConfig(relPath: string, entries: string[]): string | null
//       G16: an entry ending in `/` matches when the path has that directory (one or more
//       components) at any depth; another entry matches a file of that name (or that
//       trailing component sequence, e.g. `.cargo/config.toml`) at any depth. Returns the
//       entry, case-sensitive; null when none matches.
//
// Pinned (see also ctx.ts P1, P5–P7): a glob pattern (Glob's, find's) is allowed when its
// static prefix, resolved against the search path, is in a readable root and the rest of
// the pattern holds no `..` (so `{..,src}/*` is denied). A path that is not a string, or a
// missing one, is a deny. A deny for a path outside names the path in its reason.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { AgentType } from '../../src/config/types.ts';
import { evaluate } from '../../src/policy/evaluate.ts';
import { defaultRealpath, matchExecutableConfig, staticPrefix } from '../../src/policy/paths.ts';
import { inputKeyOf } from '../../src/policy/keys.ts';
import { EXECUTABLE_CONFIG, agentType, assertLabelled, call, fakeApprovals, makeCtx, policyTree, type CtxOptions } from './ctx.ts';

const t = policyTree();
const wt = t.worktree;
const ex = t.exchange;
const art = t.artifacts;
const out = t.outside;

const implementer = agentType('implementer');
const judge = agentType('judge');
/** A writable type with Claude's names (G11 makes none in v1; the evaluator must still handle them). */
const claudeWriter: AgentType = {
  ...judge,
  name: 'claude-writer',
  tools: ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'Bash'],
};
const claudeWriterOpts: CtxOptions = { readOnly: false };

type V = 'allow' | 'deny' | 'needs-human';
function verdict(type: AgentType, tool: string, input: Record<string, unknown>, o: CtxOptions = {}) {
  return assertLabelled(evaluate(call(tool, input), makeCtx(type, o), fakeApprovals()));
}
function expectV(type: AgentType, tool: string, input: Record<string, unknown>, v: V, o: CtxOptions = {}) {
  const r = verdict(type, tool, input, o);
  assert.equal(r.v, v, `${tool} ${JSON.stringify(input)}: ${JSON.stringify(r)}`);
  return r;
}

describe('paths: reads (pi read, ls)', () => {
  const rows: [string, V][] = [
    ['src/a.ts', 'allow'],
    [join(wt, 'src/a.ts'), 'allow'],
    ['./src/a.ts', 'allow'],
    ['sub/b.ts', 'allow'],
    [join(ex, 'report.txt'), 'allow'],
    [join(art, 'notes.md'), 'allow'],
    ['.git', 'allow'],
    ['.gitignore', 'allow'],
    ['CLAUDE.md', 'allow'],
    ['.github/workflows/ci.yml', 'allow'],
    ['node_modules/x', 'allow'],
    ['src/alias.ts', 'allow'],
    ['src/c.md', 'allow'],
    ['src/missing.ts', 'allow'],
    [join(out, 'secret.txt'), 'deny'],
    ['../outside/secret.txt', 'deny'],
    ['src/../../outside/secret.txt', 'deny'],
    [join(wt, '../outside/secret.txt'), 'deny'],
    [join(ex, '../outside/secret.txt'), 'deny'],
    ['src/leak.txt', 'deny'],
    ['escape/secret.txt', 'deny'],
    // Lexically this is <worktree>/outside/secret.txt; the kernel reads <root>/outside/secret.txt.
    ['escape/../outside/secret.txt', 'deny'],
    ['dangling', 'deny'],
    ['loop1', 'deny'],
    ['/etc/passwd', 'deny'],
    [join(t.home, '.cache/uv/x'), 'deny'],
    [join(t.home, '.cargo/bin/cargo'), 'deny'],
  ];
  for (const [path, v] of rows) {
    it(`read ${path} → ${v}`, () => void expectV(implementer, 'read', { path }, v));
  }

  it('a deny for a path outside names the path', () => {
    const p = join(out, 'secret.txt');
    const r = expectV(implementer, 'read', { path: p }, 'deny');
    assert.ok(r.v === 'deny' && r.reason.includes(p), JSON.stringify(r));
  });

  it('ls with no path lists the worktree → allow', () => void expectV(implementer, 'ls', {}, 'allow'));
  it('ls / → deny', () => void expectV(implementer, 'ls', { path: '/' }, 'deny'));
  it('ls the exchange dir → allow', () => void expectV(implementer, 'ls', { path: ex }, 'allow'));
  it('ls escape → deny', () => void expectV(implementer, 'ls', { path: 'escape' }, 'deny'));
  it('read with a non-string path → deny', () => void expectV(implementer, 'read', { path: 42 }, 'deny'));
  it('read with no path → deny', () => void expectV(implementer, 'read', {}, 'deny'));
});

describe('paths: Claude read tools (judge)', () => {
  const rows: [string, Record<string, unknown>, V][] = [
    ['Read', { file_path: join(wt, 'src/a.ts') }, 'allow'],
    ['Read', { file_path: 'src/a.ts' }, 'allow'],
    ['Read', { file_path: join(ex, 'report.txt') }, 'allow'],
    ['Read', { file_path: 'src/leak.txt' }, 'deny'],
    ['Read', { file_path: join(out, 'secret.txt') }, 'deny'],
    ['Glob', { pattern: '**/*.ts' }, 'allow'],
    ['Glob', { pattern: 'src/**/*.ts' }, 'allow'],
    ['Glob', { pattern: join(wt, 'src/*.ts') }, 'allow'],
    ['Glob', { pattern: '*', path: ex }, 'allow'],
    ['Glob', { pattern: '*.md', path: art }, 'allow'],
    ['Glob', { pattern: '/etc/**' }, 'deny'],
    ['Glob', { pattern: '/**/*' }, 'deny'],
    ['Glob', { pattern: '../outside/**' }, 'deny'],
    ['Glob', { pattern: 'src/../../outside/*.txt' }, 'deny'],
    ['Glob', { pattern: '{..,src}/*' }, 'deny'],
    ['Glob', { pattern: '**/../../outside/*' }, 'deny'],
    ['Glob', { pattern: 'escape/*' }, 'deny'],
    ['Glob', { pattern: '*.ts', path: '/etc' }, 'deny'],
    ['Glob', { pattern: '*.ts', path: 'escape' }, 'deny'],
    ['Grep', { pattern: 'x' }, 'allow'],
    ['Grep', { pattern: 'x', path: 'src' }, 'allow'],
    // A Grep pattern is a regex: `..` in it is not a path.
    ['Grep', { pattern: '..', path: 'src' }, 'allow'],
    ['Grep', { pattern: '../../etc', path: 'src' }, 'allow'],
    ['Grep', { pattern: 'x', path: '/etc' }, 'deny'],
    ['Grep', { pattern: 'x', path: '..' }, 'deny'],
  ];
  for (const [tool, input, v] of rows) {
    it(`${tool} ${JSON.stringify(input)} → ${v}`, () => void expectV(judge, tool, input, v));
  }
});

describe('paths: pi find patterns (G17 static prefix)', () => {
  const rows: [Record<string, unknown>, V][] = [
    [{ pattern: '**/*.ts' }, 'allow'],
    [{ pattern: '*.txt', path: ex }, 'allow'],
    [{ pattern: join(wt, 'src/*.ts') }, 'allow'],
    [{ pattern: '/etc/*' }, 'deny'],
    [{ pattern: '../outside/*' }, 'deny'],
    [{ pattern: '../../**' }, 'deny'],
    [{ pattern: 'src/../../outside/*' }, 'deny'],
    [{ pattern: '{..,src}/*' }, 'deny'],
    [{ pattern: '*', path: 'escape' }, 'deny'],
    [{ pattern: '**/*', path: '..' }, 'deny'],
  ];
  for (const [input, v] of rows) {
    it(`find ${JSON.stringify(input)} → ${v}`, () => void expectV(implementer, 'find', input, v));
  }
});

describe('paths: writes (pi write, edit)', () => {
  const rows: [string, V][] = [
    ['src/a.ts', 'allow'],
    [join(wt, 'src/a.ts'), 'allow'],
    ['src/new.ts', 'allow'],
    ['newdir/deeper/file.ts', 'allow'],
    ['node_modules/x', 'allow'],
    ['src/alias.ts', 'allow'],
    [join(art, 'out.md'), 'allow'],
    [join(art, 'sub/new.md'), 'allow'],
    [join(ex, 'report.txt'), 'deny'],
    [join(ex, 'new.txt'), 'deny'],
    [join(out, 'x'), 'deny'],
    ['../outside/x', 'deny'],
    ['src/../../outside/x', 'deny'],
    ['escape/new.txt', 'deny'],
    ['escape/newdir/new.txt', 'deny'],
    ['escape/../outside/new.txt', 'deny'],
    ['dangling', 'deny'],
    ['src/leak.txt', 'deny'],
    ['loop1/x', 'deny'],
    [join(t.home, '.bashrc'), 'deny'],
    ['/tmp/x', 'deny'],
  ];
  for (const [path, v] of rows) {
    it(`write ${path} → ${v}`, () => void expectV(implementer, 'write', { path, content: 'x' }, v));
  }
  it('write with a non-string path → deny', () => void expectV(implementer, 'write', { path: ['src/a.ts'], content: 'x' }, 'deny'));
  it('write with no path → deny', () => void expectV(implementer, 'write', { content: 'x' }, 'deny'));
  it('claude Write with a non-string file_path → deny', () =>
    void expectV(claudeWriter, 'Write', { file_path: 7, content: 'x' }, 'deny', claudeWriterOpts));
  it('claude Edit with no file_path → deny', () =>
    void expectV(claudeWriter, 'Edit', { old_string: 'a', new_string: 'b' }, 'deny', claudeWriterOpts));
  it('edit src/a.ts → allow', () => void expectV(implementer, 'edit', { path: 'src/a.ts', oldText: 'a', newText: 'b' }, 'allow'));
  it('edit src/leak.txt → deny', () => void expectV(implementer, 'edit', { path: 'src/leak.txt', oldText: 'a', newText: 'b' }, 'deny'));
  it('a write through a realpath that throws → deny (fail closed)', () => {
    const boom = (): string => {
      throw new Error('EIO');
    };
    expectV(implementer, 'write', { path: 'src/a.ts', content: 'x' }, 'deny', { realpath: boom });
  });
});

describe('paths: Claude write tools (a writable claude ctx)', () => {
  const rows: [string, Record<string, unknown>, V][] = [
    ['Write', { file_path: join(wt, 'src/b.ts'), content: 'x' }, 'allow'],
    ['Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }, 'allow'],
    ['MultiEdit', { file_path: 'src/a.ts', edits: [] }, 'allow'],
    ['NotebookEdit', { notebook_path: 'nb.ipynb', new_source: '' }, 'allow'],
    ['Write', { file_path: join(art, 'r.md'), content: 'x' }, 'allow'],
    ['Write', { file_path: join(out, 'x'), content: 'x' }, 'deny'],
    ['Edit', { file_path: 'escape/secret.txt', old_string: 'a', new_string: 'b' }, 'deny'],
    ['NotebookEdit', { notebook_path: join(out, 'nb.ipynb'), new_source: '' }, 'deny'],
    ['Write', { file_path: join(ex, 'report.txt'), content: 'x' }, 'deny'],
  ];
  for (const [tool, input, v] of rows) {
    it(`${tool} ${JSON.stringify(input)} → ${v}`, () => void expectV(claudeWriter, tool, input, v, claudeWriterOpts));
  }
});

describe('invariants: .git and .gitignore, for every type that writes', () => {
  const writers: [string, AgentType, string, string, CtxOptions][] = [
    ['implementer write', implementer, 'write', 'path', {}],
    ['implementer edit', implementer, 'edit', 'path', {}],
    ['claude Write', claudeWriter, 'Write', 'file_path', claudeWriterOpts],
    ['claude Edit', claudeWriter, 'Edit', 'file_path', claudeWriterOpts],
    ['grey-free implementer', { ...implementer, name: 'plain', grey: [] }, 'write', 'path', {}],
  ];
  const gitRows = ['.git', join(wt, '.git'), '.git/hooks/pre-commit', '.git/config', 'src/../.git'];
  const ignoreRows = ['.gitignore', 'sub/.gitignore', 'newdir/.gitignore', 'src/gi', 'src/../.gitignore', '.github/workflows/.gitignore', join(wt, 'sub/.gitignore')];
  for (const [label, type, tool, key, o] of writers) {
    for (const p of gitRows) {
      it(`${label} ${p} → deny`, () => void expectV(type, tool, { [key]: p, content: 'x' }, 'deny', o));
    }
    for (const p of ignoreRows) {
      it(`${label} ${p} → deny naming .gitignore`, () => {
        const r = expectV(type, tool, { [key]: p, content: 'x' }, 'deny', o);
        assert.ok(r.v === 'deny' && r.reason.includes('.gitignore'), JSON.stringify(r));
      });
    }
  }
  it('a card naming .gitignore does not lift the invariant', () =>
    void expectV(implementer, 'write', { path: '.gitignore', content: 'x' }, 'deny', { namedPaths: ['.gitignore'] }));
  it('a card naming .git does not lift the invariant', () =>
    void expectV(implementer, 'write', { path: '.git', content: 'x' }, 'deny', { namedPaths: ['.git'] }));
});

describe('executable config (§4 Bootstrap, G16)', () => {
  const asks: [string, string][] = [
    ['CLAUDE.md', 'write:CLAUDE.md'],
    [join(wt, 'CLAUDE.md'), 'write:CLAUDE.md'],
    ['sub/CLAUDE.md', 'write:CLAUDE.md'],
    ['.github/workflows/ci.yml', 'write:.github/workflows/'],
    ['.github/workflows/new.yml', 'write:.github/workflows/'],
    ['pkg/.github/workflows/a.yml', 'write:.github/workflows/'],
    ['.claude/settings.json', 'write:.claude/'],
    ['.claude/agents/x.md', 'write:.claude/'],
    ['.npmrc', 'write:.npmrc'],
    ['pkg/.cargo/config.toml', 'write:.cargo/config.toml'],
    ['.husky/pre-commit', 'write:.husky/'],
    // A symlink inside the worktree resolves to CLAUDE.md.
    ['src/c.md', 'write:CLAUDE.md'],
  ];
  for (const [path, scopeKey] of asks) {
    it(`write ${path} → needs-human, scopeKey ${scopeKey}`, () => {
      const input = { path, content: 'x' };
      const r = expectV(implementer, 'write', input, 'needs-human');
      assert.ok(r.v === 'needs-human');
      assert.equal(r.scopeKey, scopeKey);
      assert.equal(r.inputKey, inputKeyOf(call('write', input)));
    });
  }
  it('edit CLAUDE.md → needs-human, scopeKey edit:CLAUDE.md', () => {
    const r = expectV(implementer, 'edit', { path: 'CLAUDE.md', oldText: 'a', newText: 'b' }, 'needs-human');
    assert.ok(r.v === 'needs-human' && r.scopeKey === 'edit:CLAUDE.md', JSON.stringify(r));
  });
  it('claude Write CLAUDE.md → needs-human, scopeKey Write:CLAUDE.md', () => {
    const r = expectV(claudeWriter, 'Write', { file_path: 'CLAUDE.md', content: 'x' }, 'needs-human', claudeWriterOpts);
    assert.ok(r.v === 'needs-human' && r.scopeKey === 'Write:CLAUDE.md', JSON.stringify(r));
  });
  it('claude MultiEdit .github/workflows/ci.yml → needs-human, scopeKey MultiEdit:.github/workflows/', () => {
    const r = expectV(claudeWriter, 'MultiEdit', { file_path: '.github/workflows/ci.yml', edits: [] }, 'needs-human', claudeWriterOpts);
    assert.ok(r.v === 'needs-human' && r.scopeKey === 'MultiEdit:.github/workflows/', JSON.stringify(r));
  });

  const plain: string[] = ['CLAUDE.md.bak', 'docs/notCLAUDE.md', 'claude.md', '.github/ci.yml', '.github/workflows-old/x.yml', 'src/claude/x.ts', '.cargo/other.toml', 'config.toml', join(art, 'CLAUDE.md'), join(art, '.github/workflows/ci.yml')];
  for (const path of plain) {
    it(`write ${path} → allow (not executable config)`, () => void expectV(implementer, 'write', { path, content: 'x' }, 'allow'));
  }

  describe('a path the card names (task.namedPaths) → allow', () => {
    const named = { namedPaths: ['CLAUDE.md', '.github/workflows/ci.yml'] };
    for (const path of ['CLAUDE.md', join(wt, 'CLAUDE.md'), './CLAUDE.md', '.github/workflows/ci.yml', 'src/c.md']) {
      it(`write ${path} named → allow`, () => void expectV(implementer, 'write', { path, content: 'x' }, 'allow', named));
    }
    for (const path of ['sub/CLAUDE.md', '.github/workflows/new.yml', '.npmrc']) {
      it(`write ${path} not named → needs-human`, () => void expectV(implementer, 'write', { path, content: 'x' }, 'needs-human', named));
    }
  });

  for (const path of ['CLAUDE.md', '.github/workflows/ci.yml', '.claude/settings.json']) {
    it(`read ${path} → allow`, () => void expectV(implementer, 'read', { path }, 'allow'));
  }
});

describe('paths.ts helpers', () => {
  describe('defaultRealpath', () => {
    const rows: [string, string][] = [
      [join(wt, 'src/a.ts'), join(wt, 'src/a.ts')],
      [join(wt, 'src/alias.ts'), join(wt, 'src/a.ts')],
      [join(wt, 'src/leak.txt'), join(out, 'secret.txt')],
      [join(wt, 'escape/secret.txt'), join(out, 'secret.txt')],
      [join(wt, 'escape/new.txt'), join(out, 'new.txt')],
      [join(wt, 'dangling'), join(out, 'nope.txt')],
      [join(wt, 'newdir/deeper/f.ts'), join(wt, 'newdir/deeper/f.ts')],
      [join(wt, '.git/hooks/x'), join(wt, '.git/hooks/x')],
      [`${wt}/escape/../outside/secret.txt`, join(t.root, 'outside/secret.txt')],
      [`${wt}/src/../CLAUDE.md`, join(wt, 'CLAUDE.md')],
      [`${wt}/src/c.md`, join(wt, 'CLAUDE.md')],
    ];
    for (const [input, expected] of rows) {
      it(`${input.slice(t.root.length) || input} → ${expected.slice(t.root.length)}`, () => assert.equal(defaultRealpath(input), expected));
    }
    it('throws on a symlink loop', () => assert.throws(() => defaultRealpath(join(wt, 'loop1'))));
    it('evaluate with the default realpath gives the same verdicts', () => {
      const ctx = { ...makeCtx(implementer), realpath: defaultRealpath };
      assert.equal(evaluate(call('read', { path: 'escape/../outside/secret.txt' }), ctx, fakeApprovals()).v, 'deny');
      assert.equal(evaluate(call('write', { path: 'newdir/x.ts', content: '' }), ctx, fakeApprovals()).v, 'allow');
    });
  });

  describe('staticPrefix', () => {
    const rows: [string, string][] = [
      ['src/**/*.ts', 'src'],
      ['/etc/**/*.conf', '/etc'],
      ['**/*.ts', ''],
      ['*.ts', ''],
      ['../outside/*.txt', '../outside'],
      ['src/a.ts', 'src/a.ts'],
      ['/**', '/'],
      ['src/{a,b}.ts', 'src'],
      ['a/b?/c', 'a'],
      ['x/[ab]/y', 'x'],
      ['{..,src}/*', ''],
    ];
    for (const [pattern, expected] of rows) {
      it(`${pattern} → ${JSON.stringify(expected)}`, () => assert.equal(staticPrefix(pattern), expected));
    }
  });

  describe('matchExecutableConfig', () => {
    const rows: [string, string | null][] = [
      ['CLAUDE.md', 'CLAUDE.md'],
      ['docs/CLAUDE.md', 'CLAUDE.md'],
      ['CLAUDE.md.bak', null],
      ['xCLAUDE.md', null],
      ['claude.md', null],
      ['.github/workflows/ci.yml', '.github/workflows/'],
      ['pkg/.github/workflows/a.yml', '.github/workflows/'],
      ['.github/ci.yml', null],
      ['.github/workflows-old/a.yml', null],
      ['.claude/settings.json', '.claude/'],
      ['.claude/agents/x.md', '.claude/'],
      ['.claude', null],
      ['a/.cargo/config.toml', '.cargo/config.toml'],
      ['.cargo/config.toml', '.cargo/config.toml'],
      ['config.toml', null],
      ['.cargo/other.toml', null],
      ['.npmrc', '.npmrc'],
      ['.esa/config.json', '.esa/config.json'],
      ['config.json', null],
      ['.husky/pre-commit', '.husky/'],
      ['src/a.ts', null],
    ];
    for (const [rel, expected] of rows) {
      it(`${rel} → ${JSON.stringify(expected)}`, () => assert.equal(matchExecutableConfig(rel, EXECUTABLE_CONFIG), expected));
    }
  });
});
