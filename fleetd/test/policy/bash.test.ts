// src/policy/bash.ts: splitBash(cmd): { segments: string[][] } | { unparsable: string }
// (STEP-1-PLAN §2.5, §3 5a "bash segments", G13). Security-sensitive: these tables are
// adversarial on purpose. How evaluate uses the segments is in evaluate.test.ts.
//
// Rules pinned here (the plan gives the list of constructs; the output shape is ours):
//   - A segment is one simple command's argv after quote removal: single quotes literal,
//     double quotes with `\"` `\\` `\$` `` \` `` escapes, `$'...'` with C escapes
//     (`\n`, `\'`, `\xHH`), backslash escapes outside quotes, backslash-newline joined.
//   - Separators: `;` `&&` `||` `|` `|&` `&` and newlines. `#` starts a comment only at
//     the start of a word. A NUL, raw or from `$'\0'`, `$'\x00'` or `$'\c@'` (bash ends the
//     word there), and `$'\U...'` beyond U+10FFFF are unparsable.
//   - Leading `NAME=value` assignments are stripped; a segment of assignments only yields
//     an empty argv `[]` (kept, so a type with bash_prefixes can deny it). Wrappers are stripped to find the program, repeatedly: `env` (with
//     `-i`, `-u NAME`, `--`, its own assignments, and `-S <string>` whose string is split
//     into the command's words), `command` (`-p`), `exec` (`-a NAME`, `-c`, `-l`),
//     `nohup`, `time` (`-p`), `nice` (`-n N`), `timeout` (`-s SIG`, `-k DUR`,
//     `--preserve-status`, `--foreground`, then the duration), `setsid` (`-f`, `-w`),
//     `stdbuf` (`-i`/`-o`/`-e` with a mode, attached or not). A wrapper with nothing after
//     it is the program itself. Quote removal comes first, so `\git`, `'git'` and
//     `g""it` are all the program `git`.
//   - Redirections and their targets are not argv words: `>` `>>` `<` `&>` `>&N` `N>`
//     `N>&M` `<<<word`. A here-doc body is data: `<<'EOF'` / `<<"EOF"` bodies are inert,
//     an unquoted `<<EOF` body is scanned for `$(...)` and backticks; `<<-` strips
//     leading tabs; the delimiter must be the whole line; the command line goes on after
//     the `<<EOF` word; an unterminated here-doc is unparsable, and so is an unquoted
//     here-doc line ending in an odd run of backslashes (bash joins it to the next line
//     before comparing the delimiter).
//   - `(...)`, `{ ...; }`, `$(...)`, backticks (nested with `` \` ``), `<(...)`, `>(...)`
//     and `$(...)` inside `${...}` or double quotes: their contents are further segments.
//     The reserved words `!` `{` `if` `then` `elif` `else` `do` `while` `until`, and the
//     `time` keyword with its `-p` and `--` (unquoted), at a segment's start are stripped,
//     repeatedly, then the assignments; segments that are only `}` `fi` `done` `esac` vanish.
//     A function definition's body is scanned the same way (`f() { git push; }`).
//     Arithmetic (`$((...))`, `$[...]`, the `((...))` command) is not a segment of its own,
//     but a `$(...)` or backtick inside it is (bash runs it): `$(( $(cmd) ))` yields cmd.
//     Words holding an unexpanded parameter or arithmetic expansion keep its source text
//     (`$HOME`, `$((1+2))`). A parameter expansion with the `@P` transformation
//     (`${x@P}`) expands prompt escapes, which run command substitutions held in the
//     variable, so a command holding one is unparsable. A word whose written characters
//     (quote removal done, expansions not counted) hold `[` and later `$(` or a backtick
//     is unparsable: `test -v`, `[ -v`, `printf -v`, `read`, `let`, `declare`, `[[ -eq ]]`
//     and an assignment to RANDOM evaluate a subscript in it, which runs the substitution.
//   - `sh`, `bash`, `dash`, `zsh`, `ksh`, `mksh`, `ash` (by basename, also as `busybox sh`;
//     `-c` alone or in a cluster such as `-lc`)
//     and `eval` with a literal script are parsed recursively; their segments are added.
//     A script that is not literal (holds `$`, `$(...)` or backticks after quote rules) →
//     unparsable. Unbalanced quotes, parens or substitutions → unparsable.
//   - Order of segments is not pinned: exact rows compare as sorted lists; rows with
//     substitutions only require that the listed segments are present.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { splitBash } from '../../src/policy/bash.ts';

function segmentsOf(cmd: string): string[][] {
  const r = splitBash(cmd);
  assert.ok('segments' in r, `expected segments for ${JSON.stringify(cmd)}, got ${JSON.stringify(r)}`);
  return r.segments;
}
const sorted = (s: string[][]): string[] => s.map((x) => JSON.stringify(x)).sort();
const show = (s: string): string => JSON.stringify(s);

describe('splitBash: separators', () => {
  const rows: [string, string[][]][] = [
    ['ls', [['ls']]],
    ['ls -la src', [['ls', '-la', 'src']]],
    ['   ls    -la   ', [['ls', '-la']]],
    ['a; b', [['a'], ['b']]],
    ['a;b', [['a'], ['b']]],
    ['a && b || c', [['a'], ['b'], ['c']]],
    ['a&&b||c', [['a'], ['b'], ['c']]],
    ['a | b |& c', [['a'], ['b'], ['c']]],
    ['a & b', [['a'], ['b']]],
    ['a &', [['a']]],
    ['a\nb', [['a'], ['b']]],
    ['a;b&&c||d|e&f', [['a'], ['b'], ['c'], ['d'], ['e'], ['f']]],
    ['a ;\n\n b', [['a'], ['b']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => assert.deepEqual(sorted(segmentsOf(cmd)), sorted(expected)));
  }
});

describe('splitBash: quotes, escapes and comments', () => {
  const rows: [string, string[][]][] = [
    ['echo "a; b && c"', [['echo', 'a; b && c']]],
    ["echo 'a | b & c'", [['echo', 'a | b & c']]],
    ['echo "it\'s"', [['echo', "it's"]]],
    ["echo 'a'\"b\"c", [['echo', 'abc']]],
    ['echo a\\;b', [['echo', 'a;b']]],
    ['echo a\\ b', [['echo', 'a b']]],
    ['echo a\\&\\&b', [['echo', 'a&&b']]],
    // $'..' honours \' so the quote does not end there: one segment.
    ["echo $'a\\'; git push'", [['echo', "a'; git push"]]],
    // '..' does not: the backslash is literal and the quote ends, so git push is a segment.
    ["echo 'a\\'; git push", [['echo', 'a\\'], ['git', 'push']]],
    ['echo "a\\"; git push"', [['echo', 'a"; git push']]],
    ["echo $'x\\ny'", [['echo', 'x\ny']]],
    ["echo $'\\x3b'", [['echo', ';']]],
    ['echo "a\nb; git push"', [['echo', 'a\nb; git push']]],
    ['git \\\npush', [['git', 'push']]],
    ['echo hi # ; git push', [['echo', 'hi']]],
    ['echo hi #\ngit push', [['echo', 'hi'], ['git', 'push']]],
    ['echo a#b', [['echo', 'a#b']]],
    ['echo "#"; ls', [['echo', '#'], ['ls']]],
    ['ls "$HOME/x"', [['ls', '$HOME/x']]],
    ['ls ${HOME}', [['ls', '${HOME}']]],
    ['echo $((1+2))', [['echo', '$((1+2))']]],
    ["echo ''", [['echo', '']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => assert.deepEqual(sorted(segmentsOf(cmd)), sorted(expected)));
  }
});

describe('splitBash: assignments and wrappers are stripped to find the program', () => {
  const rows: [string, string[][]][] = [
    ['FOO=1 git push', [['git', 'push']]],
    ['FOO=1 BAR="a b" git push', [['git', 'push']]],
    ['GIT_DIR=/x GIT_WORK_TREE=. git commit -m x', [['git', 'commit', '-m', 'x']]],
    ['FOO=1', [[]]],
    ['FOO=1; ls', [[], ['ls']]],
    ["x='a b'; ls", [[], ['ls']]],
    ['env git push', [['git', 'push']]],
    ['env -i FOO=1 git push', [['git', 'push']]],
    ['env -u FOO git push', [['git', 'push']]],
    ['env -- git push', [['git', 'push']]],
    ['env GIT_DIR=/x git push', [['git', 'push']]],
    ["env -S 'git push'", [['git', 'push']]],
    ['command git push', [['git', 'push']]],
    ['command -p git push', [['git', 'push']]],
    ['exec git push', [['git', 'push']]],
    ['exec -a name git push', [['git', 'push']]],
    ['nohup git push', [['git', 'push']]],
    ['time git push', [['git', 'push']]],
    ['time -p git push', [['git', 'push']]],
    ['nohup env FOO=1 time -p command exec git push', [['git', 'push']]],
    ['FOO=1 env BAR=2 npm test', [['npm', 'test']]],
    ['env', [['env']]],
    ['nice git push', [['git', 'push']]],
    ['nice -n 10 git push', [['git', 'push']]],
    ['timeout 10 git push', [['git', 'push']]],
    ['timeout -s KILL -k 1 5s git push', [['git', 'push']]],
    ['timeout --preserve-status 5 git push', [['git', 'push']]],
    ['setsid git push', [['git', 'push']]],
    ['setsid -f git push', [['git', 'push']]],
    ['stdbuf -oL git push', [['git', 'push']]],
    ['stdbuf -o 0 -e L git push', [['git', 'push']]],
    ['nice timeout 5 stdbuf -o0 setsid git push', [['git', 'push']]],
    ['\\git push', [['git', 'push']]],
    ["'git' push", [['git', 'push']]],
    ['g""it push', [['git', 'push']]],
    ['"g"it push', [['git', 'push']]],
    ["g''it push", [['git', 'push']]],
    ['time A=1 git push', [['git', 'push']]],
    ['time ! git push', [['git', 'push']]],
    ['time -p -- git push', [['git', 'push']]],
    ['time { git push; }', [['git', 'push']]],
    ['! time FOO=1 nohup git push', [['git', 'push']]],
    ['/usr/bin/git push', [['/usr/bin/git', 'push']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => assert.deepEqual(sorted(segmentsOf(cmd)), sorted(expected)));
  }
});

describe('splitBash: redirections are not words', () => {
  const rows: [string, string[][]][] = [
    ['ls > out.txt', [['ls']]],
    ['ls >out.txt 2>&1', [['ls']]],
    ['ls >> log', [['ls']]],
    ['ls &>/dev/null', [['ls']]],
    ['ls >&2', [['ls']]],
    ['cat < in.txt', [['cat']]],
    ['ls 2>err | wc -l', [['ls'], ['wc', '-l']]],
    ['echo a>b', [['echo', 'a']]],
    ['echo 2 > x', [['echo', '2']]],
    ['npm test 2>&1 | tee out', [['npm', 'test'], ['tee', 'out']]],
    ['cat <<< "x; git push"', [['cat']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => assert.deepEqual(sorted(segmentsOf(cmd)), sorted(expected)));
  }
});

describe('splitBash: here-docs', () => {
  const rows: [string, string[][]][] = [
    ['cat <<EOF\ngit push\nEOF', [['cat']]],
    ["cat <<'EOF'\n$(git push)\nEOF", [['cat']]],
    ['cat <<"EOF"\n`git push`\nEOF', [['cat']]],
    ['cat <<-EOF\n\tgit push\n\tEOF\nls', [['cat'], ['ls']]],
    ['cat <<EOF\nbody\nEOF\ngit push', [['cat'], ['git', 'push']]],
    ['cat <<EOF; git push\nbody\nEOF', [['cat'], ['git', 'push']]],
    ['cat <<A <<B\na\nA\nb\nB\nls', [['cat'], ['ls']]],
    ['cat <<EOF\nEOFX\nls\nEOF', [['cat']]],
    ['cat <<EOF | wc -l\nx\nEOF', [['cat'], ['wc', '-l']]],
    // an even run of backslashes is no continuation; a quoted here-doc never joins lines
    ['cat <<E\nx\\\\\nE\nls', [['cat'], ['ls']]],
    ["cat <<'E'\nx\\\nE\nls", [['cat'], ['ls']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => assert.deepEqual(sorted(segmentsOf(cmd)), sorted(expected)));
  }
});

describe('splitBash: grouping and reserved words', () => {
  const rows: [string, string[][]][] = [
    ['(cd sub && make)', [['cd', 'sub'], ['make']]],
    ['{ git push; }', [['git', 'push']]],
    ['! git push', [['git', 'push']]],
    ['sh script.sh', [['sh', 'script.sh']]],
    ['bash', [['bash']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => assert.deepEqual(sorted(segmentsOf(cmd)), sorted(expected)));
  }
});

describe('splitBash: nested commands are further segments', () => {
  const rows: [string, string[][]][] = [
    ['echo $(git push)', [['git', 'push']]],
    ['echo "$(git push)"', [['git', 'push']]],
    ['echo `git push`', [['git', 'push']]],
    ['echo "`git push`"', [['git', 'push']]],
    ['echo $(echo $(git push))', [['git', 'push']]],
    ['echo $(echo ")"; git push)', [['git', 'push']]],
    ['echo $(echo \')\'; git push)', [['git', 'push']]],
    ['echo `echo \\`git push\\``', [['git', 'push']]],
    ['diff <(git show HEAD) <(git log)', [['git', 'show', 'HEAD'], ['git', 'log']]],
    ['tee >(git push) < x', [['git', 'push']]],
    ['echo ${X:-$(git push)}', [['git', 'push']]],
    ['FOO=$(git push) ls', [['git', 'push'], ['ls']]],
    ['FOO=$(git push)', [['git', 'push']]],
    ['x=$( (git push) )', [['git', 'push']]],
    ['(git push)', [['git', 'push']]],
    ['cat <<EOF\n$(git push)\nEOF', [['git', 'push']]],
    ['cat <<EOF\n`git commit`\nEOF', [['git', 'commit']]],
    ['cat <<< "$(git push)"', [['git', 'push']]],
    ['ls > "$(git push)"', [['git', 'push']]],
    ['if git push; then echo ok; fi', [['git', 'push']]],
    ['for f in a b; do git push; done', [['git', 'push']]],
    ['while true; do git push; done', [['git', 'push']]],
    ['echo $((1+2)) $(git push)', [['git', 'push']]],
    ['echo $(( $(git push) + 1 ))', [['git', 'push']]],
    ['echo $(( 1 + $(echo $(git push)) ))', [['git', 'push']]],
    ['echo $(( `git push` ))', [['git', 'push']]],
    ['echo $[ $(git push) ]', [['git', 'push']]],
    ['(( $(git push) ))', [['git', 'push']]],
    ['(( x = `git commit` ))', [['git', 'commit']]],
    ['echo "$(( $(git push) ))"', [['git', 'push']]],
    ['f() { git push; }; f', [['git', 'push']]],
    ['f () { ls; git push; }', [['git', 'push']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => {
      const got = sorted(segmentsOf(cmd));
      for (const seg of expected) assert.ok(got.includes(JSON.stringify(seg)), `${JSON.stringify(seg)} not in ${got.join(' ')}`);
    });
  }

  it('$((...)) is arithmetic, not a segment', () => {
    assert.deepEqual(sorted(segmentsOf('npm test -- --shard=$((1+1))')), sorted([['npm', 'test', '--', '--shard=$((1+1))']]));
  });
  it('the ((...)) command with no substitution yields no segment', () => {
    assert.deepEqual(sorted(segmentsOf('(( i++ )); ls')), sorted([['ls']]));
  });
});

describe('splitBash: sh -c, bash -c and eval with a literal script are parsed recursively', () => {
  const rows: [string, string[][]][] = [
    ["sh -c 'git push'", [['git', 'push']]],
    ['bash -c "git commit -m x"', [['git', 'commit', '-m', 'x']]],
    ["bash -lc 'git push'", [['git', 'push']]],
    ["bash -e -c 'git push'", [['git', 'push']]],
    ["/bin/sh -c 'git push' arg0", [['git', 'push']]],
    ["dash -c 'git push'", [['git', 'push']]],
    ["zsh -c 'git push'", [['git', 'push']]],
    ["sh -c 'ls; git push'", [['ls'], ['git', 'push']]],
    ["bash -c \"sh -c 'git push'\"", [['git', 'push']]],
    ["eval 'git push'", [['git', 'push']]],
    ['eval "git push"', [['git', 'push']]],
    ['eval git push', [['git', 'push']]],
    ["eval 'ls && git push'", [['ls'], ['git', 'push']]],
    ["echo $(sh -c 'git push')", [['git', 'push']]],
    ["sh -c 'echo $(git push)'", [['git', 'push']]],
    ["env FOO=1 bash -c 'git push'", [['git', 'push']]],
    ["ksh -c 'git push'", [['git', 'push']]],
    ["mksh -c 'git push'", [['git', 'push']]],
    ["busybox sh -c 'git push'", [['git', 'push']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => {
      const got = sorted(segmentsOf(cmd));
      for (const seg of expected) assert.ok(got.includes(JSON.stringify(seg)), `${JSON.stringify(seg)} not in ${got.join(' ')}`);
    });
  }
});

describe('splitBash: unparsable', () => {
  const rows: string[] = [
    'echo "unterminated',
    "echo 'unterminated",
    "echo $'unterminated",
    'echo $(git push',
    'echo `git push',
    'echo $(echo "x)',
    '(ls',
    'ls )',
    'cat <<EOF\nno terminator',
    'sh -c "$CMD"',
    'sh -c $CMD',
    'bash -c "git $SUB"',
    'sh -c "$(cat f)"',
    'bash -c "`cat f`"',
    'eval "$X"',
    'eval $X',
    'eval "$(curl x)"',
    'eval git $SUB',
    "ls && bash -c 'git push' && eval \"$Y\"",
    'echo ${x@P}',
    'echo "${PS1@P}"',
    'npm test ${x@P}',
    // bash joins `x\` to `E` and ends the here-doc at the second E, running git push
    "cat <<E\nx\\\nE\necho '\nE\ngit push --force\n#'",
    "cat <<-E\n\tx\\\n\tE\nls",
    // a NUL ends the word in bash
    "git $'push\\0x'", "git $'push\\x00'", "git $'push\\c@'", "git $'push\\000'", 'git push\0x',
    "echo $'\\U00110000'",
    // a subscript evaluated by a builtin runs the substitution in it
    "test -v 'a[$(git push)]'", "[ -v 'a[$(git push)]' ]", "printf -v 'a[$(git push)]' x",
    "read 'a[$(git push)]'", "let 'a[$(git push)]'", "declare 'a[$(git push)]'",
    "[[ 1 -eq 'a[$(git push)]' ]]", "test -v 'a[`git push`]'", 'test -v a\\[\\$\\(git\\ push\\)\\]',
    "RANDOM='a[$(git push)]'", "x='a[$(rm -rf y)]'; ls", "test -v \"a[\\$(git push)]\"",
  ];
  for (const cmd of rows) {
    it(show(cmd), () => {
      const r = splitBash(cmd);
      assert.ok('unparsable' in r, `expected unparsable, got ${JSON.stringify(r)}`);
      assert.equal(typeof r.unparsable, 'string');
      assert.ok(r.unparsable.length > 0, 'unparsable carries a reason');
    });
  }
  it('deep ${ nesting is unparsable with a reason, not a stack overflow', () => {
    const r = splitBash(`echo ${'${x:-'.repeat(5000)}y${'}'.repeat(5000)}`);
    assert.deepEqual(r, { unparsable: 'nested too deeply' });
  });
  it('deep $( nesting likewise', () => {
    const r = splitBash(`echo ${'$('.repeat(5000)}ls${')'.repeat(5000)}`);
    assert.deepEqual(r, { unparsable: 'nested too deeply' });
  });
  it('a code point beyond U+10FFFF names itself', () => {
    const r = splitBash("echo $'\\U00110000'");
    assert.ok('unparsable' in r && r.unparsable.includes('U+10FFFF'), JSON.stringify(r));
  });
});

describe('splitBash: a subscript built from expansions is not refused', () => {
  const rows: [string, string[][]][] = [
    ['echo "a[$(git push)]"', [['git', 'push']]],
    ['echo $[ $(git push) ]', [['git', 'push']]],
    ['echo "${a[1]}" "$(ls)"', [['ls']]],
  ];
  for (const [cmd, expected] of rows) {
    it(show(cmd), () => {
      const got = sorted(segmentsOf(cmd));
      for (const seg of expected) assert.ok(got.includes(JSON.stringify(seg)), `${JSON.stringify(seg)} not in ${got.join(' ')}`);
    });
  }
});
