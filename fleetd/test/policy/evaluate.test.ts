// src/policy/evaluate.ts: evaluate(call, ctx, approvals): Verdict, pure (STEP-1-PLAN §2.5,
// §3 5a; DESIGN §6, §4 Loop detection; G11–G14). File paths are in paths.test.ts; the
// segmenter in bash.test.ts. Rules shared across files are pinned in ctx.ts (P1–P8).
//
// Pinned here:
//   - Bash for a type without bash_prefixes: allowed, an unparsable command included (G13),
//     except the git deny list in any segment found; an unparsable command for a type with
//     a `Bash:` grey entry is needs-human keyed on the trimmed command (its grey entries
//     cannot be matched). The program is git when argv[0]'s
//     basename is `git`. Before the subcommand, git's global options are skipped: `-C <d>`,
//     `-c <k=v>`, `--git-dir[=]<d>`, `--work-tree[=]<d>`, `--namespace[=]<n>`, `--no-pager`,
//     `-p`, `--bare`, and the like. Denied subcommands: config, commit, update-ref, push,
//     remote (all forms); branch with `-f`, `-D`, `--force` or a short-option cluster
//     holding `f` or `D`; and G13's reset, `checkout -b|-B`, `switch -c|-C`, tag, merge,
//     rebase, cherry-pick, revert, am, stash, fetch, pull, gc, prune, worktree, notes,
//     replace, symbolic-ref, filter-branch (all forms). `git -c alias.<x>=...` is denied
//     too (an alias can run any of them). Reason: "fleetd commits; the git dir is read-only".
//   - Bash with bash_prefixes: every segment must start word-wise with a prefix, or be `cd`,
//     or be a diagnostics prefix when ctx.diagnosticsPrefixes has it. A deny names the
//     first unmatched segment as its words joined by single spaces. Unparsable → deny. A
//     segment of assignments only (an empty argv from splitBash) is unmatched → deny, so
//     a variable set in the command cannot feed an arithmetic subscript (`a[$(cmd)]`).
//   - Read-only types (ctx.readOnly): file reads with the path checks; every file write is
//     denied whatever `tools` says; Bash is allowed only when every segment is a
//     diagnostics prefix in ctx.diagnosticsPrefixes; a would-be needs-human is a deny.
//   - Stopping: every call but fleet_handoff → deny "stop and hand off now", before any
//     other check and without consulting approvals.
//   - A file path or pattern the tools would rewrite before opening is denied as malformed:
//     whitespace at an end or other than plain spaces, a leading `~` or `@`, a leading URL
//     scheme (`file:`), a NUL; so is a path or pattern present but not a string.
//   - Git short options are read as a cluster up to a value-taking letter (`-bnew-1` is
//     `-b`); a long option may be abbreviated, but an exact allowed name wins
//     (`switch --force`); an unrecognised global option before the subcommand is denied.
//   - fleet_verdict and fleet_answer are allowed here for any claude type; which node may
//     give a verdict or an answer is 5c's (the gate restricts them per node).
//
// Known gaps, for types WITHOUT bash_prefixes only, not tested and accepted (their Bash is
// allowed by default, DESIGN §6; the read-only git dir and the absent network are the real
// control there, and the git list only gives the clearer error): an unparsable command is
// allowed (unless the type has `Bash:` grey entries), so a git command inside it goes unseen; a program that is an expansion (`$GIT push`, `git${IFS}push`, `$(echo git) push`); other
// command runners (`xargs`, `sudo`, `find -exec`, `trap`, `coproc`, `parallel`); git
// configuration from the environment or a file (`GIT_CONFIG_KEY_n`/`GIT_CONFIG_COUNT`,
// `--config-env`, `GIT_CONFIG_GLOBAL`, `include.path`) defining an alias; an arithmetic
// expansion of a variable whose value holds `a[$(cmd)]`, or such a subscript reaching a
// builtin through a value rather than as written (`x=$(cat f); test -v "$x"`). For a type
// WITH bash_prefixes, an unparsable command, an unmatched program and an assignment-only
// segment are all denied, and a word written with `a[$(cmd)]` in it is unparsable
// (bash.test.ts). It still shares the data-flow gaps, a value re-evaluated by a builtin or
// by arithmetic running a command held in a file the worker wrote: `test -v "$(cat f)"`,
// `printf -v "$(cat f)" x`, `echo $(( $(cat f) ))`, `echo ${x:$(cat f)}`,
// `read x <f; echo $((x))`. bash_prefixes narrows, it does not confine (DESIGN §6: "A
// command-prefix allowlist cannot confine a worker that can write files"); bubblewrap does,
// as it does for what the prefixes themselves run (a test runner runs the tree's code).
//
// 10a (BUILD-PLAN step 2 item 10; DESIGN §6 Prose and guards). Seam, src/policy/evaluate.ts:
//   export const RULES      frozen; every id, this file's RULE_IDS exactly (renaming an id breaks the counts)
//   export type RuleId      one of them
//   export type Verdict = { v: 'allow' } | { v: 'deny'; rule: RuleId; reason: string }
//     | { v: 'needs-human'; rule: RuleId; reason: string; scopeKey: string; inputKey: string }
// Pinned here:
//   - One id per distinct condition, never derived from the call; reasons stay byte-identical to what they were
//     (the table below holds the literal text).
//   - A read-only type's converted ask is a deny keeping the rule of the ask converted (out[0]), so ask.* appears on
//     denies; ask.home-bind, ask.executable-config and ask.bash-unparsable cannot convert, since a read-only type's
//     file writes and unparsable commands are denied earlier (write.read-only, bash.unparsable).
//   - needs-human carries the rule of the first ungranted ask, the one its scopeKey names.
//   - Completeness: the table fires every id of RULES but gate.* (fired in gate.test.ts), esa.* (esa/backend.test.ts), fleet.* and claude.* (gate-claude-names.test.ts, item 4), and every verdict of this
//     file and paths.test.ts passes ctx.ts's assertLabelled (P10).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentType } from '../../src/config/types.ts';
import * as evaluateModule from '../../src/policy/evaluate.ts';
import { evaluate } from '../../src/policy/evaluate.ts';
import { splitBash } from '../../src/policy/bash.ts';
import { inputKeyOf, scopeKeyOf } from '../../src/policy/keys.ts';
import { classify } from '../../src/policy/classify.ts';
import { join } from 'node:path';
import {
  DIAGNOSTICS, GIT_REASON, NOT_AMONG, STOP_REASON, agentType, assertLabelled, call, fakeApprovals, makeCtx, policyTree, ruleIds, yesApprovals,
  type CtxOptions, type FakeApprovals,
} from './ctx.ts';

const t = policyTree();
const implementer = agentType('implementer');
const reviewer = agentType('reviewer');
const judge = agentType('judge');
const diag = agentType('diag');

type V = 'allow' | 'deny' | 'needs-human';
function run(type: AgentType, tool: string, input: Record<string, unknown>, o: CtxOptions = {}, a: FakeApprovals = fakeApprovals()) {
  return assertLabelled(evaluate(call(tool, input), makeCtx(type, o), a));
}
function expectV(type: AgentType, tool: string, input: Record<string, unknown>, v: V, o: CtxOptions = {}, a?: FakeApprovals) {
  const r = run(type, tool, input, o, a);
  assert.equal(r.v, v, `${type.name} ${tool} ${JSON.stringify(input)}: ${JSON.stringify(r)}`);
  return r;
}
const bashOf = (type: AgentType): string => (type.model !== undefined ? 'Bash' : 'bash');
function expectBash(type: AgentType, command: string, v: V, o: CtxOptions = {}, a?: FakeApprovals) {
  return expectV(type, bashOf(type), { command }, v, o, a);
}
function reasonOf(r: { v: string; reason?: string }): string {
  return 'reason' in r && typeof r.reason === 'string' ? r.reason : '';
}
function ruleOf(r: { v: string; rule?: string }): string | undefined {
  return r.rule;
}

describe('tools: only those the type declares (§6, §1)', () => {
  const rows: [AgentType, string, Record<string, unknown>][] = [
    [implementer, 'Agent', { prompt: 'x' }],
    [implementer, 'SendMessage', { to: 'x' }],
    [implementer, 'WebFetch', { url: 'https://example.com' }],
    [implementer, 'Read', { file_path: 'src/a.ts' }],
    [implementer, 'subagent', {}],
    [reviewer, 'write', { path: 'src/a.ts', content: 'x' }],
    [reviewer, 'edit', { path: 'src/a.ts', oldText: 'a', newText: 'b' }],
    [judge, 'Bash', { command: 'ls' }],
    [judge, 'Write', { file_path: 'src/a.ts', content: 'x' }],
    [judge, 'read', { path: 'src/a.ts' }],
    [judge, 'Agent', { prompt: 'x' }],
    [judge, 'AskUserQuestion', { questions: [] }],
  ];
  for (const [type, tool, input] of rows) {
    it(`${type.name} ${tool} → deny "not among this type's tools"`, () => {
      const r = expectV(type, tool, input, 'deny');
      assert.match(reasonOf(r), NOT_AMONG);
      assert.equal(ruleOf(r), 'tool.not-among');
    });
  }
  it('a tool the classifier does not know is denied even when `tools` lists it', () => {
    expectV({ ...implementer, tools: [...implementer.tools, 'TodoWrite'] }, 'TodoWrite', { todos: [] }, 'deny');
  });
  it('a listed tool is allowed (reviewer read)', () => void expectV(reviewer, 'read', { path: 'src/a.ts' }, 'allow'));
});

describe('the fleet tools: a closed set per backend, each allowed only when listed (DESIGN §10, D-P19(2); citations are 5b/5c)', () => {
  const claudeTools = ['fleet_handoff', 'fleet_ask', 'fleet_verdict', 'fleet_answer', 'fleet_escalate'];
  const piTools = ['fleet_handoff', 'fleet_escalate', 'ask_parent'];
  const gitTools = ['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status'];
  // Each type its listed ones (a judge: verdict, answer, escalate; diag, a producer: handoff, ask, escalate).
  for (const type of [judge, diag]) {
    for (const tool of claudeTools.filter((x) => type.tools.includes(x))) it(`${type.name} ${tool} → allow`, () => void expectV(type, tool, { summary: 's', citations: [] }, 'allow'));
  }
  for (const type of [implementer, reviewer]) {
    for (const tool of piTools) it(`${type.name} ${tool} → allow`, () => void expectV(type, tool, { question: 'q', citations: [] }, 'allow'));
  }
  for (const tool of gitTools) {
    it(`judge (git: true) ${tool} → allow`, () => void expectV(judge, tool, {}, 'allow'));
    it(`diag (no git) ${tool} → deny "not among this type's tools"`, () => {
      const r = expectV(diag, tool, {}, 'deny');
      assert.match(reasonOf(r), NOT_AMONG);
      assert.equal(ruleOf(r), 'tool.not-among');
    });
  }
  const unknown: [AgentType, string][] = [
    [judge, 'fleet_assign'], [judge, 'fleet_status'], [judge, 'fleet_result'], [judge, 'fleet_cancel'],
    [judge, 'fleet_retry'], [judge, 'fleet_unseen'], [judge, 'fleet_approve'], [judge, 'fleet_git_push'],
    [judge, 'fleet_handoff_x'], [judge, 'ask_parent'],
    [implementer, 'fleet_ask'], [implementer, 'fleet_verdict'], [implementer, 'fleet_answer'],
    [implementer, 'fleet_git_log'], [implementer, 'fleet_assign'], [{ ...implementer, name: 'impl-git', git: true }, 'fleet_git_diff'],
  ];
  for (const [type, tool] of unknown) {
    it(`${type.name} ${tool} → deny`, () => void expectV(type, tool, {}, 'deny', {}, yesApprovals()));
  }
  // D-P19(2): a fleet tool only when the type's `tools` lists it, on both backends; pi's ask_parent is fleet_ask.
  const unlisted: [AgentType, string][] = [
    [{ ...judge, tools: judge.tools.filter((t) => t !== 'fleet_handoff') }, 'fleet_handoff'],
    [{ ...judge, tools: judge.tools.filter((t) => t !== 'fleet_verdict') }, 'mcp__fleet__fleet_verdict'],
    [{ ...implementer, tools: implementer.tools.filter((t) => t !== 'fleet_ask') }, 'ask_parent'],
    [{ ...implementer, tools: implementer.tools.filter((t) => t !== 'fleet_escalate') }, 'fleet_escalate'],
  ];
  for (const [type, tool] of unlisted) {
    it(`D-P19(2): ${type.name} ${tool}, not listed → tool.not-among`, () =>
      assert.equal(ruleOf(expectV(type, tool, { citations: [] }, 'deny', {}, yesApprovals())), 'tool.not-among'));
  }
  const localJudge: AgentType = { ...implementer, name: 'local-judge', tools: [...implementer.tools, 'fleet_verdict', 'fleet_answer'] };
  for (const tool of ['fleet_verdict', 'fleet_answer']) {
    it(`D-P19(2): a profile type listing ${tool} → allow`, () => void expectV(localJudge, tool, { citations: [] }, 'allow'));
  }
});

describe('Bash without bash_prefixes: allowed except the git deny list (§6, G13)', () => {
  const denied = [
    'git config user.name x', 'git config --get user.name', 'git commit -m x', 'git commit --amend --no-edit',
    'git update-ref refs/heads/main HEAD', 'git branch -f main HEAD', 'git branch -D old', 'git branch --force main HEAD',
    'git branch --delete --force old', 'git branch -d -f old', 'git branch -df old', 'git push', 'git push origin main',
    'git remote add x y', 'git remote -v',
    // through git's global options and other spellings
    'git -C /tmp push', 'git -C sub commit -m x', 'git -c user.name=x commit -m y', 'git -c k=v -C d push',
    'git --git-dir=/x push', 'git --git-dir /x push', 'git --work-tree=. commit -m x', 'git --no-pager push', 'git -p push',
    '/usr/bin/git push', 'GIT_DIR=/x git push', 'env GIT_DIR=/x git push', 'env -i GIT_DIR=/x GIT_WORK_TREE=. git commit -m x',
    'git -c alias.p=push p', "git -c alias.st='!sh -c x' st",
    // in any segment, nested, or through a shell
    'ls && git push', 'ls; git push', 'ls | git push', 'ls || git commit -m x', 'echo $(git push)', 'echo `git commit -m x`',
    'echo "$(git push)"', 'diff <(git push) x', "sh -c 'git push'", 'bash -c "cd x && git push"', "bash -lc 'git push'",
    "eval 'git push'", 'nohup git push &', 'time git commit -m x', 'time A=1 git push', 'time ! git push',
    'time { git push; }', "busybox sh -c 'git push'", "ksh -c 'git push'", 'exec git push', 'command git push', "env -S 'git push'",
    '(git push)', '{ git push; }', 'f() { git push; }; f', 'cat <<EOF\n$(git push)\nEOF', 'if true; then git push; fi',
    'echo $(( $(git push) ))', 'echo $[ $(git push) ]', '(( $(git push) ))',
    '\\git push', "'git' push", 'g""it push', 'nice git push', 'timeout 5 git push', 'setsid git push', 'stdbuf -oL git push',
    // G13's further ref-moving commands
    'git reset --hard HEAD~1', 'git reset', 'git checkout -b x', 'git checkout -B x', 'git switch -c x', 'git switch -C x',
    'git tag v1', 'git tag', 'git merge x', 'git rebase main', 'git cherry-pick abc', 'git revert abc', 'git am p.patch',
    'git stash', 'git stash list', 'git fetch', 'git pull', 'git gc', 'git prune', 'git worktree add x', 'git notes add',
    'git replace a b', 'git symbolic-ref HEAD refs/heads/x', 'git filter-branch',
    // a value glued to the option, abbreviations, and config keys that run code
    'git checkout -bnew-1', 'git branch -Dold-1', 'git switch -c1', 'git switch -cfeat/x', 'git checkout -qb x',
    'git branch --forc x', 'git switch --create x', 'git checkout --orph x', '/usr/lib/git-core/git-push',
    'git -c Alias.p=push p', 'git -c include.path=/x status', 'git -c core.hooksPath=/x status',
    'git -c core.fsmonitor=/x status', 'git -c core.sshCommand=/x status',
  ];
  for (const command of denied) {
    it(`deny ${JSON.stringify(command)}`, () => {
      const r = expectBash(implementer, command, 'deny');
      assert.ok(reasonOf(r).includes(GIT_REASON), JSON.stringify(r));
      assert.equal(ruleOf(r), 'git.denied');
    });
  }

  const allowed = [
    'git status', 'git diff', 'git diff --cached', 'git log --oneline -5', 'git show HEAD', 'git -C sub status',
    'git --no-pager log', '/usr/bin/git diff', 'git branch', 'git branch -a', 'git branch --list', 'git checkout src/a.ts',
    'git checkout -- src/a.ts', 'git switch feature', 'git branch newname', 'git switch --force main',
    'git branch -uorigin/feat', 'git branch -- -f',
    'git branch -m a b', 'git branch -M a b', 'git branch -c a b', 'git branch -C a b', 'git blame src/a.ts', 'git ls-files', 'git rev-parse HEAD', 'git --version', 'git',
    'git -c color.ui=never log', "echo 'git push'", 'echo "git commit"', 'echo git push', "grep -r 'git push' .",
    "cat <<'EOF'\ngit push\nEOF", 'npm test', 'npm install', 'ls -la', 'rm -rf build', 'df -h', 'cd /etc && cat passwd',
    'python3 -c "print(1)"',
  ];
  for (const command of allowed) {
    it(`allow ${JSON.stringify(command)}`, () => void expectBash(implementer, command, 'allow'));
  }

  it('an option abbreviation is named in the reason', () => {
    assert.ok(reasonOf(expectBash(implementer, 'git checkout --orph x', 'deny')).includes('--orph'));
  });
  it('an unrecognised git global option → deny', () => assert.equal(ruleOf(expectBash(implementer, 'git --frob status', 'deny')), 'git.global-option'));

  it('the deny list beats the grey zone: implementer greys `git push`, still deny', () => {
    const r = expectBash(implementer, 'git push origin x', 'deny', {}, yesApprovals());
    assert.ok(reasonOf(r).includes(GIT_REASON));
    assert.equal(ruleOf(r), 'git.denied');
  });
});

describe('Bash with bash_prefixes (reviewer: npm test, node --test)', () => {
  const allowed = [
    'npm test', 'npm test -- --x', 'node --test', 'node --test test/a.test.ts', 'cd sub && npm test', 'cd /etc && npm test',
    'cd', 'FOO=1 npm test', 'env CI=1 npm test', 'npm test > out.txt 2>&1', 'npm test; node --test', '(cd sub && npm test)',
    'npm test &', 'npm test -- --shard=$((1+1))', "npm test $'\\x3b' git push", 'npm test "a; git push"',
    'time A=1 npm test', 'time -p npm test',
  ];
  for (const command of allowed) it(`allow ${JSON.stringify(command)}`, () => void expectBash(reviewer, command, 'allow'));

  const denied: [string, string | null][] = [
    ['npm testing', 'npm testing'],
    ['npm', 'npm'],
    ['npm install', 'npm install'],
    ['node --test-only', 'node --test-only'],
    ['node test', 'node test'],
    ['ls', 'ls'],
    ['git status', 'git status'],
    ['npm test | tee out.txt', 'tee out.txt'],
    ['npm test && rm -rf x', 'rm -rf x'],
    ['npm test "$(rm -rf x)"', 'rm -rf x'],
    ['npm test `curl x`', 'curl x'],
    ['npm test; git push', null],
    ['cd sub && make', 'make'],
    ['$NPM test', null],
    ['df -h', 'df -h'],
    ['npm test "unterminated', null],
    ['eval "$X"', null],
    ['/usr/local/bin/evil; npm test', null],
    ['npm test -- --n=$(( $(rm -rf x) ))', 'rm -rf x'],
    ['npm test -- --n=$[ `rm -rf x` ]', 'rm -rf x'],
    ['(( $(rm -rf x) )); npm test', 'rm -rf x'],
    ['npm test ${x@P}', null],
    ["x='a[$(rm -rf y)]'; npm test ${a[x]}", null],
    ['FOO=1; npm test', null],
    ['npm test; BAR=$((1+1))', null],
    // bash joins `x\` to `E`, ends the here-doc at the second E and runs rm
    ["npm test <<E\nx\\\nE\nnpm test '\nE\nrm -rf y\n#'", null],
    ["npm test $'\\0'", null],
  ];
  for (const [command, named] of denied) {
    it(`deny ${JSON.stringify(command)}${named ? ` naming ${JSON.stringify(named)}` : ''}`, () => {
      const r = expectBash(reviewer, command, 'deny');
      if (named) assert.ok(reasonOf(r).includes(named), JSON.stringify(r));
    });
  }

  describe('prefixes naming builtins that evaluate a subscript', () => {
    const builtins: AgentType = { ...reviewer, name: 'builtin-reviewer', bash_prefixes: ['npm test', 'test -v', 'printf -v', 'read', 'let'] };
    for (const command of ['test -v HOME', 'printf -v x %s y', 'let x=1+1']) {
      it(`builtin-reviewer allow ${JSON.stringify(command)}`, () => void expectBash(builtins, command, 'allow'));
    }
    const denied = [
      "test -v 'a[$(rm -rf y)]'", "printf -v 'a[$(rm -rf y)]' x", "read 'a[$(rm -rf y)]' < /dev/null",
      "let 'a[`rm -rf y`]'", 'test -v a\\[\\$\\(rm\\ -rf\\ y\\)\\]', "npm test; RANDOM='a[$(rm -rf y)]'",
    ];
    for (const command of denied) {
      it(`builtin-reviewer deny ${JSON.stringify(command)}`, () => void expectBash(builtins, command, 'deny'));
    }
  });

  describe('a diagnostics prefix only for a type with diagnostics: true', () => {
    const diagReviewer: AgentType = { ...reviewer, name: 'diag-reviewer', diagnostics: true };
    for (const command of ['df -h', 'npm test && free -m', 'nvidia-smi', 'rocm-smi --showuse', 'uptime', 'ps aux']) {
      it(`diag-reviewer allow ${JSON.stringify(command)}`, () => void expectBash(diagReviewer, command, 'allow'));
    }
    for (const command of ['ps aux | grep node', 'dfx', 'df -h; ls']) {
      it(`diag-reviewer deny ${JSON.stringify(command)}`, () => void expectBash(diagReviewer, command, 'deny'));
    }
    it('reviewer (no diagnostics) deny uptime', () => void expectBash(reviewer, 'uptime', 'deny'));
    it('the prefixes come from ctx: diagnostics declared but ctx set empty → deny', () =>
      void expectBash(diagReviewer, 'df -h', 'deny', { diagnosticsPrefixes: [] }));
  });
});

describe('read-only types (G11; §6 Read-only types, Grey zone)', () => {
  it('judge Read/Grep/Glob inside → allow', () => {
    expectV(judge, 'Read', { file_path: 'src/a.ts' }, 'allow');
    expectV(judge, 'Grep', { pattern: 'x', path: 'src' }, 'allow');
    expectV(judge, 'Glob', { pattern: '**/*.ts' }, 'allow');
    expectV(judge, 'Read', { file_path: join(t.exchange, 'report.txt') }, 'allow');
    expectV(judge, 'Read', { file_path: join(t.artifacts, 'notes.md') }, 'allow');
  });
  it('judge Read outside → deny', () => void expectV(judge, 'Read', { file_path: join(t.outside, 'secret.txt') }, 'deny'));

  const judgeWriter: AgentType = { ...judge, name: 'judge-writer', tools: [...judge.tools, 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash'] };
  const writes: [string, Record<string, unknown>][] = [
    ['Write', { file_path: 'src/a.ts', content: 'x' }],
    ['Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }],
    ['MultiEdit', { file_path: 'src/a.ts', edits: [] }],
    ['NotebookEdit', { notebook_path: 'nb.ipynb', new_source: '' }],
    ['Write', { file_path: 'CLAUDE.md', content: 'x' }],
  ];
  for (const [tool, input] of writes) {
    it(`a read-only type's ${tool} ${JSON.stringify(input)} → deny, even with every approval`, () =>
      assert.equal(ruleOf(expectV(judgeWriter, tool, input, 'deny', {}, yesApprovals())), 'write.read-only'));
  }
  // 3c (G471, G472): a read-only Claude type holding Write writes its own artifact dir (evaluate-readonly-writes.test.ts).
  it('a read-only claude type\'s Write in its artifact dir → allow', () =>
    void expectV(judgeWriter, 'Write', { file_path: join(t.artifacts, 'x.md'), content: 'x' }, 'allow'));
  it('a read-only pi type (readOnly forced) write → deny', () =>
    void expectV(implementer, 'write', { path: 'src/a.ts', content: 'x' }, 'deny', { readOnly: true }));

  for (const command of ['ls', 'df -h', 'npm test', 'cat src/a.ts']) {
    it(`a read-only type without diagnostics: Bash ${JSON.stringify(command)} → deny`, () => void expectBash(judgeWriter, command, 'deny'));
  }
  for (const command of ['df -h', 'nvidia-smi', 'free -m', 'ps aux', 'uptime', 'rocm-smi']) {
    it(`diag: Bash ${JSON.stringify(command)} → allow`, () => void expectBash(diag, command, 'allow'));
  }
  for (const command of ['df -h && ls', 'ls', 'df -h; git push', 'ps aux | grep x', 'echo "$(df)"', 'df "x', 'cd / && df']) {
    it(`diag: Bash ${JSON.stringify(command)} → deny`, () => void expectBash(diag, command, 'deny'));
  }
  it('diag Bash is the diagnostics set only: ctx without it → deny', () => void expectBash(diag, 'df -h', 'deny', { diagnosticsPrefixes: [] }));

  it('what would be needs-human is a deny: an MCP tool in type.mcp, even when granted', () => {
    const judgeMcp: AgentType = { ...judge, name: 'judge-mcp', mcp: ['github:get_issue'] };
    const a = yesApprovals();
    assert.equal(ruleOf(expectV(judgeMcp, 'mcp__github__get_issue', { n: 1 }, 'deny', {}, a)), 'ask.mcp');
    assert.equal(a.grantedCalls.length + a.takeCalls.length, 0, 'read-only types never consult approvals');
  });
  it('what would be needs-human is a deny: a grey entry', () => {
    assert.equal(ruleOf(expectV({ ...judge, name: 'judge-grey', grey: ['Read'] }, 'Read', { file_path: 'src/a.ts' }, 'deny')), 'ask.grey-tool');
    assert.equal(ruleOf(expectV({ ...diag, name: 'diag-grey', grey: ['Bash:df'] }, 'Bash', { command: 'df -h' }, 'deny')), 'ask.bash-grey');
  });
});

describe('MCP (G12)', () => {
  const implMcp: AgentType = { ...implementer, name: 'impl-mcp', mcp: ['github:get_issue'] };
  it('a server:tool in type.mcp → needs-human with scopeKey server:tool', () => {
    const c = call('mcp__github__get_issue', { n: 1 });
    const r = expectV(implMcp, c.tool, c.input, 'needs-human');
    assert.ok(r.v === 'needs-human');
    assert.equal(r.scopeKey, 'github:get_issue');
    assert.equal(r.inputKey, inputKeyOf(c));
    assert.equal(r.scopeKey, scopeKeyOf(c, classify(c, 'esa')));
    assert.equal(r.rule, 'ask.mcp');
  });
  it('granted for this type → allow', () => {
    const a = fakeApprovals({ grants: [['impl-mcp', 'mcp__github__get_issue', 'github:get_issue']] });
    expectV(implMcp, 'mcp__github__get_issue', { n: 1 }, 'allow', {}, a);
  });
  for (const tool of ['mcp__github__create_issue', 'mcp__other__get_issue', 'mcp__githubx__get_issue']) {
    it(`${tool} not in type.mcp → deny`, () => void expectV(implMcp, tool, {}, 'deny', {}, yesApprovals()));
  }
  it('a grey server:tool does not admit a tool missing from type.mcp → deny', () =>
    void expectV({ ...implementer, name: 'impl-grey-mcp', grey: ['github:get_issue'] }, 'mcp__github__get_issue', {}, 'deny'));
});

describe('grey entries (G12) on a writable type', () => {
  for (const command of ['npm publish', 'npm publish --tag next', 'FOO=1 npm publish', 'npm test && npm publish', "sh -c 'npm publish'", 'echo $(npm publish)']) {
    it(`implementer bash ${JSON.stringify(command)} → needs-human`, () => void expectBash(implementer, command, 'needs-human'));
  }
  it('the Bash scopeKey is the program plus first non-option word of the grey segment (G14)', () => {
    const c = call('bash', { command: 'npm publish --tag next' });
    const r = expectV(implementer, c.tool, c.input, 'needs-human');
    assert.ok(r.v === 'needs-human');
    assert.equal(r.scopeKey, 'npm publish');
    assert.equal(r.inputKey, inputKeyOf(c));
    assert.equal(r.rule, 'ask.bash-grey');
  });
  it('the key comes from the segment that matched, not the first: npm test && npm publish → npm publish', () => {
    const r = expectBash(implementer, 'npm test && npm publish', 'needs-human');
    assert.ok(r.v === 'needs-human' && r.scopeKey === 'npm publish', JSON.stringify(r));
  });
  it('a grant of the first segment does not launder a later grey one', () => {
    const a = fakeApprovals({ grants: [['implementer', 'bash', 'npm test']] });
    const r = expectBash(implementer, 'npm test && npm publish', 'needs-human', {}, a);
    assert.ok(r.v === 'needs-human' && r.scopeKey === 'npm publish', JSON.stringify(r));
  });
  it('a grant of the grey segment allows the call', () => {
    const a = fakeApprovals({ grants: [['implementer', 'bash', 'npm publish']] });
    void expectBash(implementer, 'npm test && npm publish', 'allow', {}, a);
  });
  describe('two grey segments: each must be granted', () => {
    const twoGrey: AgentType = { ...implementer, name: 'two-grey', grey: ['Bash:npm publish', 'Bash:docker'] };
    const cmd = 'npm publish && docker run x';
    it('none granted → needs-human keyed on the first', () => {
      const r = expectBash(twoGrey, cmd, 'needs-human');
      assert.ok(r.v === 'needs-human' && r.scopeKey === 'npm publish', JSON.stringify(r));
    });
    it('the first granted → needs-human keyed on the second', () => {
      const r = expectBash(twoGrey, cmd, 'needs-human', {}, fakeApprovals({ grants: [['two-grey', 'bash', 'npm publish']] }));
      assert.ok(r.v === 'needs-human' && r.scopeKey === 'docker run', JSON.stringify(r));
    });
    it('both granted → allow', () => {
      const a = fakeApprovals({ grants: [['two-grey', 'bash', 'npm publish'], ['two-grey', 'bash', 'docker run']] });
      void expectBash(twoGrey, cmd, 'allow', {}, a);
    });
  });
  describe('an unparsable command for a type with a Bash: grey entry asks, keyed on the whole command', () => {
    for (const command of ['npm publish ${x@P}', 'npm publish; echo ${x@P}', '  sh -c "$CMD" ', 'echo "unterminated']) {
      it(`implementer bash ${JSON.stringify(command)} → needs-human`, () => {
        const r = expectBash(implementer, command, 'needs-human');
        assert.ok(r.v === 'needs-human' && r.scopeKey === command.trim(), JSON.stringify(r));
        assert.equal(r.rule, 'ask.bash-unparsable');
      });
    }
    // unparsable is allowed for a type without bash_prefixes and without Bash: grey entries (G13)
    for (const command of ['npm publish ${x@P}', 'sh -c "$CMD"', 'echo "unterminated']) {
      it(`a type without Bash: grey entries: allow ${JSON.stringify(command)}`, () =>
        void expectBash({ ...implementer, name: 'plain', grey: ['write'] }, command, 'allow'));
    }
  });
  for (const command of ['npm test', 'npm publisher', 'echo npm publish', "echo 'npm publish'"]) {
    it(`implementer bash ${JSON.stringify(command)} → allow`, () => void expectBash(implementer, command, 'allow'));
  }
  it('a bare tool name greys that tool', () =>
    void expectV({ ...implementer, name: 'impl-grey-write', grey: ['write'] }, 'write', { path: 'src/a.ts', content: 'x' }, 'needs-human'));
  it('deny beats grey: a grey write tool writing .gitignore → deny', () =>
    void expectV({ ...implementer, name: 'impl-grey-write', grey: ['write'] }, 'write', { path: '.gitignore', content: 'x' }, 'deny'));
});

describe('malformed paths: forms the tools rewrite before opening', () => {
  const secret = join(t.outside, 'secret.txt');
  const rows: [AgentType, string, Record<string, unknown>][] = [
    [implementer, 'read', { path: `@${secret}` }],
    [implementer, 'read', { path: `file://${secret}` }],
    [implementer, 'read', { path: 'file:src/a.ts' }],
    [implementer, 'read', { path: '~/.cache/uv/x' }],
    [implementer, 'read', { path: '~' }],
    [implementer, 'read', { path: 'src/a.ts\0' }],
    [implementer, 'read', { path: 'src/a.ts\u00a0' }],
    [implementer, 'read', { path: '\u2003src/a.ts' }],
    [implementer, 'read', { path: 'src/\u00a0a.ts' }],
    [implementer, 'write', { path: '@.git/config', content: 'x' }],
    [implementer, 'write', { path: '@CLAUDE.md', content: 'x' }],
    [implementer, 'write', { path: '~/.cache/uv/x', content: 'x' }],
    [implementer, 'write', { path: ' src/a.ts', content: 'x' }],
    [implementer, 'find', { pattern: '~/.cache/*' }],
    [implementer, 'find', { pattern: '*', path: '@src' }],
    [judge, 'Read', { file_path: ` ${secret}` }],
    [judge, 'Read', { file_path: `${secret} ` }],
    [judge, 'Glob', { pattern: '~/.cache/*' }],
    [judge, 'Glob', { pattern: '@src/*' }],
    [judge, 'Grep', { pattern: 'x', path: '~' }],
  ];
  for (const [type, tool, input] of rows) {
    it(`${type.name} ${tool} ${JSON.stringify(input)} → deny`, () => {
      const r = expectV(type, tool, input, 'deny', {}, yesApprovals());
      assert.equal(ruleOf(r), typeof input.pattern === 'string' && /^[~@]/.test(input.pattern) ? 'pattern.malformed' : 'path.malformed');
    });
  }
  const malformed: [AgentType, string, Record<string, unknown>][] = [
    [implementer, 'find', { pattern: '*', path: 42 }],
    [implementer, 'find', { pattern: 42 }],
    [implementer, 'grep', { pattern: 'x', path: {} }],
    [implementer, 'ls', { path: null }],
    [judge, 'Glob', { pattern: '*', path: 42 }],
    [judge, 'Glob', { pattern: 42 }],
    [judge, 'Grep', { pattern: 'x', path: {} }],
  ];
  for (const [type, tool, input] of malformed) {
    it(`${type.name} ${tool} ${JSON.stringify(input)} → deny (a present non-string path or pattern)`, () =>
      assert.equal(ruleOf(expectV(type, tool, input, 'deny')), 'call.malformed'));
  }
});

describe('home binds (§1 "writes to a writable home bind")', () => {
  it('a write inside a writable bind → needs-human, scopeKey write:~/.cache/uv', () => {
    const r = expectV(implementer, 'write', { path: join(t.home, '.cache/uv/pkg/x'), content: 'x' }, 'needs-human');
    assert.ok(r.v === 'needs-human' && r.scopeKey === 'write:~/.cache/uv', JSON.stringify(r));
    assert.equal(r.rule, 'ask.home-bind');
  });
  it('a bind spelled ~/.cache/uv has the same key', () => {
    const tildeBind: AgentType = { ...implementer, name: 'tilde-bind', home_binds: [{ path: '~/.cache/uv', writable: true }] };
    const r = expectV(tildeBind, 'write', { path: join(t.home, '.cache/uv/x'), content: 'x' }, 'needs-human');
    assert.ok(r.v === 'needs-human' && r.scopeKey === 'write:~/.cache/uv', JSON.stringify(r));
  });
  it('a write inside a read-only bind → deny', () =>
    void expectV(implementer, 'write', { path: join(t.home, '.cargo/bin/evil'), content: 'x' }, 'deny'));
  it('a write elsewhere in home → deny', () => void expectV(implementer, 'write', { path: join(t.home, '.bashrc'), content: 'x' }, 'deny'));
  it('a type with no binds: the same path → deny', () =>
    void expectV({ ...implementer, name: 'no-binds', home_binds: [] }, 'write', { path: join(t.home, '.cache/uv/x'), content: 'x' }, 'deny'));
  it('a read-only type: a write inside a writable bind → deny', () =>
    void expectV(implementer, 'write', { path: join(t.home, '.cache/uv/x'), content: 'x' }, 'deny', { readOnly: true }));
});

describe('stopping (§4 Loop detection)', () => {
  const rows: [AgentType, string, Record<string, unknown>][] = [
    [implementer, 'read', { path: 'src/a.ts' }],
    [implementer, 'write', { path: 'src/a.ts', content: 'x' }],
    [implementer, 'bash', { command: 'ls' }],
    [implementer, 'bash', { command: 'npm publish' }],
    [implementer, 'ask_parent', { question: 'q' }],
    [implementer, 'fleet_escalate', { reason: 'r' }],
    [implementer, 'Agent', {}],
    [judge, 'Read', { file_path: 'src/a.ts' }],
    [judge, 'fleet_ask', { question: 'q' }],
    [judge, 'fleet_verdict', {}],
  ];
  for (const [type, tool, input] of rows) {
    it(`${type.name} ${tool} → deny "${STOP_REASON}"`, () => {
      const a = yesApprovals();
      const r = expectV(type, tool, input, 'deny', { stopping: true }, a);
      assert.ok(reasonOf(r).includes(STOP_REASON), JSON.stringify(r));
      assert.equal(ruleOf(r), 'stop.handoff-only');
      assert.equal(a.grantedCalls.length + a.takeCalls.length, 0);
    });
  }
  for (const type of [implementer, diag]) {   // a judge lists no handoff (D-P19(2)): a producer of each backend
    it(`${type.name} fleet_handoff → allow`, () => void expectV(type, 'fleet_handoff', { summary: 's', citations: [] }, 'allow', { stopping: true }));
  }
});

describe('4d: a prefixed claude name is evaluated as its bare name (G61, G433)', () => {
  it('diag (claude, no git) mcp__fleet__fleet_git_log → deny tool.not-among, as the bare name', () => {
    const r = expectV(diag, 'mcp__fleet__fleet_git_log', { args: [] }, 'deny');
    assert.equal(ruleOf(r), 'tool.not-among');
    assert.match(reasonOf(r), /^fleet_git_log is not among/);
    assert.equal(ruleOf(expectV(diag, 'fleet_git_log', { args: [] }, 'deny')), 'tool.not-among');
  });
  it('judge (claude, git) mcp__fleet__fleet_git_log → allow', () => void expectV(judge, 'mcp__fleet__fleet_git_log', { args: [] }, 'allow'));
  it('stopping: diag mcp__fleet__fleet_handoff → allow', () =>
    void expectV(diag, 'mcp__fleet__fleet_handoff', { summary: 's', citations: [] }, 'allow', { stopping: true }));
  it('stopping: judge mcp__fleet__fleet_verdict → deny stop.handoff-only', () =>
    assert.equal(ruleOf(expectV(judge, 'mcp__fleet__fleet_verdict', {}, 'deny', { stopping: true })), 'stop.handoff-only'));
  for (const name of ['fleet_bogus', 'Read', 'mcp__fleet__fleet_verdict']) {
    it(`judge mcp__fleet__${name} → deny fleet.unknown-tool, stopping or not`, () => {
      assert.equal(ruleOf(expectV(judge, `mcp__fleet__${name}`, { file_path: 'src/a.ts' }, 'deny')), 'fleet.unknown-tool');
      assert.equal(ruleOf(expectV(judge, `mcp__fleet__${name}`, { file_path: 'src/a.ts' }, 'deny', { stopping: true })), 'fleet.unknown-tool');
    });
  }
  it('esa: implementer mcp__fleet__fleet_handoff is an MCP name → deny tool.not-among under the name as issued', () => {
    const r = expectV(implementer, 'mcp__fleet__fleet_handoff', { summary: 's', citations: [] }, 'deny');
    assert.equal(ruleOf(r), 'tool.not-among');
    assert.match(reasonOf(r), /^mcp__fleet__fleet_handoff is not among/);
  });
});

describe('approvals (§6 Approval scope, Replacement)', () => {
  const publish = call('bash', { command: 'npm publish' });

  it('granted(type, tool, scopeKey) true → allow, asked with exactly those', () => {
    const a = fakeApprovals({ grants: [['implementer', 'bash', 'npm publish']] });
    expectV(implementer, publish.tool, publish.input, 'allow', {}, a);
    assert.deepEqual(a.grantedCalls, [['implementer', 'bash', 'npm publish']]);
  });
  it('a grant for another type, tool or scope → still needs-human', () => {
    for (const g of [['reviewer', 'bash', 'npm publish'], ['implementer', 'Bash', 'npm publish'], ['implementer', 'bash', 'npm install']] as [string, string, string][]) {
      expectV(implementer, publish.tool, publish.input, 'needs-human', {}, fakeApprovals({ grants: [g] }));
    }
  });
  it('a grant is checked before a replacement, which stays unspent', () => {
    const key = inputKeyOf(publish);
    const a = fakeApprovals({ grants: [['implementer', 'bash', 'npm publish']], replacements: [[7, 'bash', key]] });
    expectV(implementer, publish.tool, publish.input, 'allow', {}, a);
    assert.equal(a.replacements.length, 1);
  });
  it('takeReplacement({ tool, inputKey }) allows once; a second identical call is asked again', () => {
    const a = fakeApprovals({ replacements: [[7, 'bash', inputKeyOf(publish)]] });
    expectV(implementer, publish.tool, publish.input, 'allow', {}, a);
    assert.deepEqual(a.takeCalls[0], [7, 'bash', inputKeyOf(publish)]);
    expectV(implementer, publish.tool, publish.input, 'needs-human', {}, a);
  });
  it('a replacement matches normalised input: surrounding whitespace does not matter', () => {
    const a = fakeApprovals({ replacements: [[7, 'bash', inputKeyOf(publish)]] });
    expectV(implementer, 'bash', { command: '  npm publish \n' }, 'allow', {}, a);
  });
  it('a replacement for other input or another task → needs-human', () => {
    const a = fakeApprovals({ replacements: [[7, 'bash', inputKeyOf(publish)]] });
    expectV(implementer, 'bash', { command: 'npm publish --tag x' }, 'needs-human', {}, a);
    expectV(implementer, publish.tool, publish.input, 'needs-human', { taskId: 8 }, a);
    assert.equal(a.replacements.length, 1);
  });
  it('a replacement for executable config uses the file call’s input key', () => {
    const c = call('write', { path: 'CLAUDE.md', content: 'x' });
    const a = fakeApprovals({ replacements: [[7, 'write', inputKeyOf(c)]] });
    expectV(implementer, c.tool, c.input, 'allow', {}, a);
    expectV(implementer, c.tool, c.input, 'needs-human', {}, a);
  });

  const denies: [AgentType, string, Record<string, unknown>, string][] = [
    [implementer, 'write', { path: '.gitignore', content: 'x' }, 'invariant.gitignore'],
    [implementer, 'write', { path: '.git/config', content: 'x' }, 'invariant.git-dir'],
    [implementer, 'bash', { command: 'git push' }, 'git.denied'],
    [implementer, 'write', { path: join(t.outside, 'x'), content: 'x' }, 'write.outside'],
    [implementer, 'write', { path: join(t.exchange, 'x'), content: 'x' }, 'write.exchange-dir'],
    [implementer, 'Agent', {}, 'tool.not-among'],
    [reviewer, 'bash', { command: 'rm -rf /' }, 'bash.not-in-prefixes'],
  ];
  for (const [type, tool, input, rule] of denies) {
    it(`approvals never lift a deny: ${type.name} ${tool} ${JSON.stringify(input)}`, () => {
      const a = yesApprovals();
      assert.equal(ruleOf(expectV(type, tool, input, 'deny', {}, a)), rule);
      assert.equal(a.grantedCalls.length + a.takeCalls.length, 0, 'not consulted for a deny');
    });
  }
  it('approvals are not consulted for an allow', () => {
    const a = yesApprovals();
    expectV(implementer, 'bash', { command: 'npm test' }, 'allow', {}, a);
    expectV(implementer, 'read', { path: 'src/a.ts' }, 'allow', {}, a);
    assert.equal(a.grantedCalls.length + a.takeCalls.length, 0);
  });
  it('the diagnostics constant matches DESIGN §6', () => assert.deepEqual(DIAGNOSTICS, ['rocm-smi', 'nvidia-smi', 'df', 'free', 'ps', 'uptime']));
});

describe('rule ids (10a; DESIGN §6 Prose and guards)', () => {
  // Spelled out: an id is what firings are counted under, so a rename or a removal must show up here.
  const RULE_IDS = [
    'stop.handoff-only', 'tool.not-among', 'call.malformed', 'path.none', 'path.malformed', 'path.unresolved', 'read.outside',
    'pattern.malformed', 'pattern.dotdot', 'write.read-only', 'write.exchange-dir', 'write.outside', 'invariant.gitignore',
    'invariant.git-dir', 'bash.not-string', 'bash.not-in-prefixes', 'bash.unparsable', 'bash.read-only-diagnostics', 'git.denied',
    'git.global-option', 'ask.mcp', 'ask.grey-tool', 'ask.home-bind', 'ask.executable-config', 'ask.bash-unparsable', 'ask.bash-grey',
    'gate.check-only', 'gate.citations', 'gate.internal', 'gate.aborted',
    'esa.withdrawn', 'esa.stale', 'esa.citations', 'esa.internal',
    // Item 4 (4d): fleet.unknown-tool fires at the gate's entry and in evaluate() (the 4d describe below); claude.* in the claude backend (4h).
    'fleet.unknown-tool', 'claude.unknown-callback', 'claude.outcome-recorded', 'claude.stop', 'claude.internal',
    // 3c: the producer's output check at the handoff and the write freeze.
    'gate.out-artifact', 'claude.write-in-flight',
    // 3k: a spec-revision verdict only on an escalation rung, with { kind, text } notes.
    'gate.revision-rung', 'gate.revision-notes',
    // 2026-11-08: a send-back verdict names a node it can go to.
    'gate.send-back-target',
  ];
  const whyOf = (command: string): string => {
    const r = splitBash(command);
    assert.ok('unparsable' in r, `harness: ${command} is unparsable`);
    return r.unparsable;
  };
  const secret = join(t.outside, 'secret.txt');
  const writable = (over: Partial<AgentType>): AgentType => ({ ...implementer, name: 'impl-over', ...over });
  const judgeWriter: AgentType = { ...judge, name: 'judge-writer', tools: [...judge.tools, 'Write'] };
  const bind = join(t.home, '.cache/uv/x');

  interface Row { rule: string; v: 'deny' | 'needs-human'; type: AgentType; tool: string; input: Record<string, unknown>; reason: string; o?: CtxOptions }
  const row = (rule: string, v: Row['v'], type: AgentType, tool: string, input: Record<string, unknown>, reason: string, o?: CtxOptions): Row =>
    ({ rule, v, type, tool, input, reason, ...(o !== undefined ? { o } : {}) });
  const table: Row[] = [
    row('stop.handoff-only', 'deny', implementer, 'read', { path: 'src/a.ts' }, 'stop and hand off now: only fleet_handoff is allowed', { stopping: true }),
    row('tool.not-among', 'deny', implementer, 'Agent', {}, "Agent is not among this type's tools"),
    row('tool.not-among', 'deny', diag, 'fleet_git_log', {}, "fleet_git_log is not among this type's tools"),
    row('tool.not-among', 'deny', writable({ mcp: ['github:get_issue'] }), 'mcp__github__create_issue', {}, "mcp__github__create_issue is not among this type's tools"),
    row('call.malformed', 'deny', implementer, 'find', { pattern: 42 }, 'malformed call: pattern is not a string'),
    row('path.none', 'deny', implementer, 'read', {}, 'the call names no path'),
    row('path.malformed', 'deny', implementer, 'read', { path: '~/x' }, 'malformed path "~/x": starts with ~ or @'),
    row('path.malformed', 'deny', implementer, 'read', { path: 'file:x' }, 'malformed path "file:x": starts with a URL scheme'),
    row('path.malformed', 'deny', implementer, 'read', { path: ' x' }, 'malformed path " x": has whitespace at an end or other than plain spaces'),
    row('path.malformed', 'deny', implementer, 'read', { path: 'x\0' }, 'malformed path "x\\u0000": holds a NUL'),
    row('path.unresolved', 'deny', implementer, 'read', { path: 'loop1' }, 'loop1 cannot be resolved'),
    row('path.unresolved', 'deny', implementer, 'write', { path: 'loop1', content: 'x' }, 'loop1 cannot be resolved'),
    row('read.outside', 'deny', implementer, 'read', { path: secret }, `${secret} is outside the worktree, the exchange dir and the artifact dir`),
    row('read.outside', 'deny', implementer, 'find', { pattern: `${t.outside}/*` }, `${t.outside}/* is outside the worktree, the exchange dir and the artifact dir`),
    row('pattern.malformed', 'deny', implementer, 'find', { pattern: '~/.cache/*' }, 'malformed pattern "~/.cache/*": starts with ~ or @'),
    row('pattern.dotdot', 'deny', implementer, 'find', { pattern: 'src/*/../x' }, 'the pattern src/*/../x holds ..'),
    row('write.read-only', 'deny', judgeWriter, 'Write', { file_path: 'src/a.ts', content: 'x' }, 'a read-only type writes no files'),
    row('write.read-only', 'deny', judgeWriter, 'Write', { file_path: 'CLAUDE.md', content: 'x' }, 'a read-only type writes no files'),
    row('write.exchange-dir', 'deny', implementer, 'write', { path: join(t.exchange, 'x'), content: 'x' }, `${join(t.exchange, 'x')} is in the exchange dir, which is read-only`),
    row('write.outside', 'deny', implementer, 'write', { path: secret, content: 'x' }, `${secret} is outside the worktree and the artifact dir`),
    row('invariant.gitignore', 'deny', implementer, 'write', { path: 'sub/.gitignore', content: 'x' }, 'fleetd owns every .gitignore; a file tool may not write one'),
    row('invariant.git-dir', 'deny', implementer, 'write', { path: '.git/config', content: 'x' }, 'fleetd commits; the git dir is read-only: no file tool writes under .git'),
    row('bash.not-string', 'deny', implementer, 'bash', { command: 42 }, 'the Bash command is not a string'),
    row('bash.not-in-prefixes', 'deny', reviewer, 'bash', { command: 'npm test && rm -rf x' }, 'Bash: "rm -rf x" matches none of this type\'s bash_prefixes'),
    row('bash.unparsable', 'deny', reviewer, 'bash', { command: 'npm test "a' }, `Bash: the command cannot be read (${whyOf('npm test "a')})`),
    row('bash.unparsable', 'deny', diag, 'Bash', { command: 'df "x' }, `Bash: the command cannot be read (${whyOf('df "x')})`),
    row('bash.read-only-diagnostics', 'deny', diag, 'Bash', { command: '' }, 'Bash: a read-only type runs only the diagnostics set'),
    row('bash.read-only-diagnostics', 'deny', diag, 'Bash', { command: 'df -h && ls -l' }, 'Bash: a read-only type runs only the diagnostics set, not "ls -l"'),
    row('git.denied', 'deny', implementer, 'bash', { command: 'git push origin x' }, 'fleetd commits; the git dir is read-only: git push is denied'),
    row('git.denied', 'deny', implementer, 'bash', { command: 'git branch -D x' }, 'fleetd commits; the git dir is read-only: git branch -D is denied'),
    row('git.denied', 'deny', implementer, 'bash', { command: 'git -c alias.p=push p' }, 'fleetd commits; the git dir is read-only: git -c alias.p=push is denied'),
    row('git.global-option', 'deny', implementer, 'bash', { command: 'git --frob status' }, 'git: the global option --frob is not recognised, so the subcommand cannot be found'),
    row('ask.mcp', 'needs-human', writable({ mcp: ['github:get_issue'] }), 'mcp__github__get_issue', {}, 'MCP github:get_issue reaches past the sandbox'),
    row('ask.grey-tool', 'needs-human', writable({ grey: ['write'] }), 'write', { path: 'src/a.ts', content: 'x' }, 'write is grey for this type'),
    row('ask.home-bind', 'needs-human', implementer, 'write', { path: bind, content: 'x' }, `${bind} is in the writable home bind ~/.cache/uv`),
    row('ask.executable-config', 'needs-human', implementer, 'write', { path: 'CLAUDE.md', content: 'x' }, 'CLAUDE.md is executable config (CLAUDE.md) the card does not name'),
    row('ask.bash-unparsable', 'needs-human', implementer, 'bash', { command: ' echo "a ' }, `the command cannot be read (${whyOf(' echo "a ')}), so its grey entries cannot be checked`),
    row('ask.bash-grey', 'needs-human', implementer, 'bash', { command: 'npm test && npm publish --tag x' }, '"npm publish --tag x" is grey for this type'),
    // A read-only type's converted ask: a deny, the ask's rule, the reason prefixed as before.
    row('ask.mcp', 'deny', { ...judge, name: 'judge-mcp', mcp: ['github:get_issue'] }, 'mcp__github__get_issue', {}, 'read-only types never ask: MCP github:get_issue reaches past the sandbox'),
    row('ask.grey-tool', 'deny', { ...judge, name: 'judge-grey', grey: ['Read'] }, 'Read', { file_path: 'src/a.ts' }, 'read-only types never ask: Read is grey for this type'),
    row('ask.bash-grey', 'deny', { ...diag, name: 'diag-grey', grey: ['Bash:df'] }, 'Bash', { command: 'df -h' }, 'read-only types never ask: "df -h" is grey for this type'),
  ];
  for (const r of table) {
    it(`${r.rule}: ${r.type.name} ${r.tool} ${JSON.stringify(r.input)} → ${r.v}, the reason unchanged`, () => {
      const got = expectV(r.type, r.tool, r.input, r.v, r.o ?? {});
      assert.equal(ruleOf(got), r.rule);
      assert.equal(reasonOf(got), r.reason);
    });
  }

  it('RULES is frozen and holds each id once, exactly the pinned list', () => {
    assert.ok(Object.isFrozen(evaluateModule.RULES));
    const ids = ruleIds();
    assert.equal(new Set(ids).size, ids.length, 'unique');
    assert.deepEqual([...ids].sort(), [...RULE_IDS].sort());
  });
  it('an id is short dotted kebab, never a path, a command or free text', () => {
    for (const id of ruleIds()) {
      assert.match(id, /^[a-z]+(-[a-z]+)*\.[a-z]+(-[a-z]+)*$/, id);
      assert.ok(id.length <= 32, id);
    }
  });
  it('completeness: the table fires every id in RULES but gate.*, esa.*, fleet.* and claude.* (fired in gate.test.ts, gate-claude-names.test.ts, esa/backend.test.ts and the claude backend\'s tests)', () => {
    const fired = new Set(table.map((r) => r.rule));
    assert.deepEqual(ruleIds().filter((id) => !/^(gate|esa|fleet|claude)\./.test(id) && !fired.has(id)), [], 'an id with no row');
    assert.deepEqual([...fired].filter((id) => !ruleIds().includes(id)), [], 'a row with no id');
  });
  it('an id does not move with the call: other paths and commands, the same id', () => {
    for (const path of ['/etc/passwd', join(t.outside, 'npm publish; rm -rf')]) {
      assert.equal(ruleOf(expectV(implementer, 'write', { path, content: 'x' }, 'deny')), 'write.outside');
    }
    for (const sub of ['commit', 'fetch', 'gc']) assert.equal(ruleOf(expectBash(implementer, `git ${sub}`, 'deny')), 'git.denied');
  });

  describe('several asks on one call: the rule of the first ungranted, as its scopeKey', () => {
    const greyWrite = writable({ grey: ['write'] });
    const c = { path: 'CLAUDE.md', content: 'x' };
    it('none granted: the first', () => {
      const r = expectV(greyWrite, 'write', c, 'needs-human');
      assert.ok(r.v === 'needs-human' && r.scopeKey === 'write:CLAUDE.md' && r.rule === 'ask.executable-config', JSON.stringify(r));
    });
    it('the first granted: the second', () => {
      const r = expectV(greyWrite, 'write', c, 'needs-human', {}, fakeApprovals({ grants: [['impl-over', 'write', 'write:CLAUDE.md']] }));
      assert.ok(r.v === 'needs-human' && r.scopeKey === 'write' && r.rule === 'ask.grey-tool', JSON.stringify(r));
    });
    it('all granted, or a replacement: a plain allow, no rule', () => {
      assert.deepEqual(expectV(greyWrite, 'write', c, 'allow', {}, yesApprovals()), { v: 'allow' });
      const key = inputKeyOf(call('write', c));
      assert.deepEqual(expectV(greyWrite, 'write', c, 'allow', {}, fakeApprovals({ replacements: [[7, 'write', key]] })), { v: 'allow' });
    });
    it('a read-only type converts the first ask', () => {
      const r = expectV({ ...diag, name: 'diag-two', grey: ['Bash', 'Bash:df'] }, 'Bash', { command: 'df -h' }, 'deny');
      assert.equal(ruleOf(r), 'ask.bash-grey');
    });
  });
});
