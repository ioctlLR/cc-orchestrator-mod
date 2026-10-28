// Sub-item 2a: fleetd's git runner and its environment (STEP-2-PLAN §2.3, §3 2a, §6 G43 as amended
// by G98 in BUILD-STATUS; DESIGN §4 "Commits and snapshots": "never relying on the worktree's .git
// file").
//
// Real git on temp repos. Every "never runs" case plants a marker-writing script and, wherever git
// would run it, first shows under plain git (the helper's own env) that the plant does fire: a
// control, so a pass means fleetd's runner stopped it, not that the plant was inert.
//
// Seams pinned here (§2.3 names `git` and `GitEnv`; the env builder is not named there):
//   - `src/git/run.ts`: `git(e: GitEnv, args, o?: { input?, okCodes? })` → `{ stdout, code }`, and the
//     `GitEnv` type `{ gitDir, workTree?, env }`.
//   - `src/git/env.ts`: `gitEnv(p: Paths, o: { gitDir: string; workTree?: string }): GitEnv`, the only
//     way fleetd builds a GitEnv (tests never hand-build `env`), and `ensureGitconfig(p: Paths)`
//     (sync or async), which writes `<state>/gitconfig` and is idempotent.
//   - `src/daemon/paths.ts`: `Paths.gitconfig` is `<state>/gitconfig`. `PathArgs.projects` (G42) is
//     optional: `paths()` makes it `<state>/projects` when absent (test/daemon/paths.test.ts); the
//     no-flag default (`~/projects`) is computed in `src/daemon/args.ts` (G42, G77). These tests pass
//     `<state>/projects`.
//
// Rules pinned here (G98 amends G43; DESIGN.md leaves the rest implicit):
//   - the invariant (G98): before every command, git() lists the config git would read (under its
//     own env, which makes the listing inert) and refuses, naming the key and its origin, any entry
//     not from the command line, `<state>/gitconfig` or the repo's common `config`, and any repo key
//     outside what fleetd writes: `core.{filemode,bare,logallrefupdates,ignorecase,symlinks,
//     precomposeunicode}`, `remote.<n>.{url,fetch,pushurl}` whose url is `https://github.com/...` or an
//     absolute path, and the value-pinned keys (owner's ruling 2026-10-20 18:15, as amended by
//     REMOTE-HELPER-2026-10-20 decision 4, ruled 2026-10-23): `receive.denynonfastforwards` only
//     `true`, `core.repositoryformatversion` only `0` or `1`, `extensions.objectformat` only `sha1` or
//     `sha256`, and no other `extensions.*` key. `core.sharedrepository` is refused at any value,
//     `1` included: fleetd's clones are `git init --bare` with no `--shared` (DESIGN §2b). A pinned
//     value is compared as git lists it (the stored spelling: a hand-written `yes` is refused). A
//     listing git itself refuses (an invalid `extensions.objectformat`) is a refusal too, and its
//     message names the key (git's stderr does). A refused command never runs: the table below runs
//     one clean command through fleetd's runner on the same env first (so a runner that checks once
//     per env or git dir and caches is caught), plants one key (or include) per row, shows under plain
//     git that git would run it where it would, then checks `git(e, ['update-ref', 'refs/heads/x',
//     'HEAD'])` rejects naming the key, the ref is absent and no marker was written. The mechanism is
//     not pinned beyond that.
//   - the `-c` set stays as depth and is pinned by value (`config --get`): core.hooksPath=/dev/null,
//     core.fsmonitor=false, protocol.allow=never, protocol.file.allow=always,
//     protocol.https.allow=always, diff.ignoreSubmodules=all, status.submoduleSummary=false,
//     fetch.recurseSubmodules=false, submodule.recurse=false. So on a clean config ssh://, git:// and
//     ext:: are refused at once, and local-path push and fetch work.
//   - `<state>/gitconfig` holds `user.name = fleetd`, `user.email = fleetd@localhost` and
//     `core.hooksPath = /dev/null`; git's author and committer identity under fleetd's env is
//     `fleetd <fleetd@localhost>` whatever the owner's config or fleetd's process env says.
//   - git() reads no system or global config: `git config --show-origin --list` names no file under
//     the owner's HOME, XDG_CONFIG_HOME or /etc, and does name `<state>/gitconfig`.
//   - nothing from fleetd's own process environment steers git: fleetd's env is built, not inherited.
//     HOME and XDG_CONFIG_HOME in it are fleetd's own, never the process's, so the process HOME's
//     `~/.netrc` sends no credentials and its `~/.config/git/ignore` ignores nothing (`add -A` stages
//     a name it lists). GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY,
//     GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY/VALUE, GIT_CONFIG_SYSTEM, GIT_AUTHOR_NAME,
//     GIT_COMMITTER_NAME, GIT_EXTERNAL_DIFF and GIT_SSH_COMMAND set in process.env change nothing;
//     GIT_ASKPASS and SSH_ASKPASS (a desktop session's GUI askpass) never run.
//   - hooks in the git dir's hooks/ never run (core.hooksPath=/dev/null): checked on diff, add,
//     commit, update-ref, push and fetch by remote name, worktree add and status. Not covered: hooks
//     of a local push *target* (git's local transport drops `-c` settings for the receiving side,
//     checked with git 2.53); fleetd's own bare clones carry no runnable hooks
//     (test/git/project-create.test.ts), and pushes into them go through `git_stream`, whose
//     receive-pack runs with fleetd's own `core.hooksPath` (test/git/stream.test.ts).
//   - a worktree whose `.git` file was rewritten to point at another repo is ignored: git() works on
//     the git dir and work tree it is given, wherever the process cwd is.
//   - a code in `okCodes` (default [0]) resolves with `code`; any other exit rejects with an Error whose
//     message includes git's stderr. `input` is written to git's stdin.
//   - an HTTP remote asking for credentials gets none and the call settles (no prompt, no owner helper,
//     no process GIT_ASKPASS or SSH_ASKPASS, no `~/.netrc`). Each source is first shown, under plain
//     git, to send credentials. A repo's own helper and core.askPass are table rows. fleetd's `-c` set
//     allows only file and https, so this test re-allows http on its own command line
//     (`-c protocol.http.allow=always` before `ls-remote`) to reach a plain-HTTP server.
//
// Not covered here (a G-item for 2b/2c, BUILD-STATUS beside G98): a nested repository inside a work
// tree (an already-tracked gitlink whose nested tree changed) runs that repo's `filter.*.clean` on
// `add -A` even under the full `-c` set; the listing above sees only the outer repo's config. The
// gate before `add -A` is 2b/2c's.
//
// Against the pre-rework run.ts (core.sharedrepository pinned to `1`) the `core.sharedrepository=1`
// row fails; every other row passes there too.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { git } from '../../src/git/run.ts';
import { gitEnv, ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { scaf, sh, gitTry, gitAsync, commit, bareRepo, plantHook, markerScript, credScript, markerLines } from '../helpers/git-repo.ts';

// ---- a hostile owner HOME for the whole file: global config that would run code and lie about identity ----

const HOME_ROOT = tmpDir('fleetd-git-home-');
const HOME = path.join(HOME_ROOT, 'home');
const XDG = path.join(HOME, '.config');
const HOME_MARKER = path.join(HOME_ROOT, 'HOME-MARKER');
// Named in the owner's ~/.config/git/ignore: a runner that inherits HOME or XDG_CONFIG_HOME skips it.
const OWNER_IGNORED = 'owner-ignored.txt';
// fleetd's own process may carry a desktop session's askpass (SSH_ASKPASS, a GUI dialog) or a
// GIT_ASKPASS; git must never use them. They are replaced for this file by marker scripts that answer
// at once, so a runner that inherits them is caught by the markers instead of popping a dialog.
const ASKPASS = path.join(HOME, 'askpass.sh');
const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'DISPLAY', 'WAYLAND_DISPLAY'] as const;
const savedEnv: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

before(() => {
  fs.mkdirSync(path.join(XDG, 'git'), { recursive: true });
  const hooks = path.join(HOME, 'hooks');
  for (const h of ['pre-commit', 'commit-msg', 'post-commit', 'reference-transaction', 'post-index-change', 'pre-push', 'post-checkout'])
    plantHook(hooks, h, HOME_MARKER);
  const fsm = markerScript(path.join(HOME, 'fsmonitor.sh'), HOME_MARKER, 'global-fsmonitor');
  const ssh = markerScript(path.join(HOME, 'ssh.sh'), HOME_MARKER, 'global-ssh', 1);
  const cred = path.join(HOME, 'cred.sh');
  fs.writeFileSync(cred, `#!/bin/sh\necho global-credential >> '${HOME_MARKER}'\necho username=owner\necho password=owner-secret\n`, { mode: 0o755 });
  const body = [
    '[user]', '\tname = Owner Person', '\temail = owner@home.invalid',
    '[core]', `\thooksPath = ${hooks}`, `\tfsmonitor = ${fsm}`, `\tsshCommand = ${ssh}`,
    '[credential]', `\thelper = ${cred}`,
    '[alias]', `\tstatus = !${fsm}`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(HOME, '.gitconfig'), body);
  fs.writeFileSync(path.join(XDG, 'git', 'config'), body);
  // Read by git through curl and by git's default core.excludesFile, whatever GIT_CONFIG_GLOBAL says.
  fs.writeFileSync(path.join(HOME, '.netrc'), 'machine 127.0.0.1\nlogin owner\npassword netrc-secret\n', { mode: 0o600 });
  fs.writeFileSync(path.join(XDG, 'git', 'ignore'), `${OWNER_IGNORED}\n`);
  process.env.HOME = HOME;
  process.env.XDG_CONFIG_HOME = XDG;
  fs.writeFileSync(ASKPASS, `#!/bin/sh\necho process-askpass >> '${HOME_MARKER}'\necho leaked\n`, { mode: 0o755 });
  process.env.GIT_ASKPASS = ASKPASS;
  process.env.SSH_ASKPASS = ASKPASS;
  process.env.SSH_ASKPASS_REQUIRE = 'force';
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  // Harness check: plain git that does read global config fires the owner's hooks.
  const probe = path.join(HOME_ROOT, 'probe');
  fs.mkdirSync(probe);
  gitTry(probe, ['init', '-q'], { HOME, XDG_CONFIG_HOME: XDG, GIT_CONFIG_GLOBAL: undefined as unknown as string });
  gitTry(probe, ['commit', '-q', '--allow-empty', '-m', 'probe'], { HOME, XDG_CONFIG_HOME: XDG, GIT_CONFIG_GLOBAL: undefined as unknown as string });
  assert.ok(markerLines(HOME_MARKER).includes('pre-commit'), 'harness: the hostile global hooksPath does not fire under plain git');
  fs.rmSync(HOME_MARKER);
});

after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ---- per-test setup ----

interface Ctx { root: string; p: Paths; repo: string; head: string; marker: string }

async function setup(): Promise<Ctx> {
  const root = tmpDir();
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const p = paths({ stateDir: state, configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock'), projects: path.join(state, 'projects') });
  await ensureGitconfig(p);
  const r = scaf(path.join(root, 'repo'), { files: { 'a.txt': 'a\n' } });
  return { root, p, repo: r.dir, head: r.head, marker: path.join(root, 'MARKER') };
}

function envOf(c: Ctx, workTree = true) {
  return gitEnv(c.p, workTree ? { gitDir: path.join(c.repo, '.git'), workTree: c.repo } : { gitDir: path.join(c.repo, '.git') });
}

function assertNoMarkers(c: Ctx): void {
  assert.deepEqual(markerLines(c.marker), [], `a repo plant ran: ${markerLines(c.marker).join(', ')}`);
  assert.deepEqual(markerLines(HOME_MARKER), [], `the owner's global config ran: ${markerLines(HOME_MARKER).join(', ')}`);
}

async function ok(e: ReturnType<typeof gitEnv>, args: string[], o?: { input?: string }): Promise<string> {
  const r = await git(e, args, o);
  assert.equal(r.code, 0);
  return r.stdout.trim();
}

const real = (p: string) => fs.realpathSync(p);

describe('fleetd git env: paths and <state>/gitconfig (G43)', { timeout: 60_000 }, () => {
  it('Paths.gitconfig is <state>/gitconfig; ensureGitconfig writes user fleetd <fleetd@localhost> and hooksPath /dev/null, idempotently', async () => {
    const c = await setup();
    assert.equal(c.p.gitconfig, path.join(c.p.stateDir, 'gitconfig'));
    const read = (k: string) => sh(c.root, ['config', '--file', c.p.gitconfig, '--get', k]);
    assert.equal(read('user.name'), 'fleetd');
    assert.equal(read('user.email'), 'fleetd@localhost');
    assert.equal(read('core.hooksPath'), '/dev/null');
    const before = fs.readFileSync(c.p.gitconfig, 'utf8');
    await ensureGitconfig(c.p);
    assert.equal(fs.readFileSync(c.p.gitconfig, 'utf8'), before);
  });

  it('reads no system or global config: only <state>/gitconfig, the repo and the command line', async () => {
    const c = await setup();
    const e = envOf(c);
    const list = await ok(e, ['config', '--show-origin', '--list']);
    assert.ok(list.includes(`file:${c.p.gitconfig}`), `<state>/gitconfig not read:\n${list}`);
    assert.ok(!list.includes(HOME), `owner config read:\n${list}`);
    assert.ok(!/file:\/etc\//.test(list), `system config read:\n${list}`);
    assert.equal(await ok(e, ['config', '--get', 'user.name']), 'fleetd');
    assert.equal(await ok(e, ['config', '--get', 'user.email']), 'fleetd@localhost');
    assert.match(await ok(e, ['var', 'GIT_COMMITTER_IDENT']), /^fleetd <fleetd@localhost> /);
    assert.match(await ok(e, ['var', 'GIT_AUTHOR_IDENT']), /^fleetd <fleetd@localhost> /);
    // The -c set, as depth behind the config check.
    for (const [k, v] of [
      ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'],
      ['protocol.allow', 'never'], ['protocol.file.allow', 'always'], ['protocol.https.allow', 'always'],
      ['diff.ignoreSubmodules', 'all'], ['status.submoduleSummary', 'false'],
      ['fetch.recurseSubmodules', 'false'], ['submodule.recurse', 'false'],
    ] as const) assert.equal(await ok(e, ['config', '--get', k]), v, `${k} is not ${v}`);
    assertNoMarkers(c);
  });

  it("nothing from fleetd's own process environment steers git", async () => {
    const c = await setup();
    const decoy = scaf(path.join(c.root, 'decoy'), { files: { 'd.txt': 'decoy\n' } });
    plantHook(path.join(decoy.gitDir, 'hooks'), 'reference-transaction', c.marker);
    const sysFile = path.join(c.root, 'system.gitconfig');
    fs.writeFileSync(sysFile, `[user]\n\tname = Injected System\n[core]\n\thooksPath = ${path.join(c.root, 'sys-hooks')}\n`);
    plantHook(path.join(c.root, 'sys-hooks'), 'reference-transaction', c.marker);
    const extDiff = markerScript(path.join(c.root, 'ext-diff.sh'), c.marker, 'external-diff');
    const decoyObjects = path.join(c.root, 'decoy-objects');
    fs.mkdirSync(decoyObjects);

    // Controls under plain git: the owner's ignore file and an external diff do apply.
    fs.writeFileSync(path.join(c.repo, OWNER_IGNORED), 'owner ignores this\n');
    assert.equal(gitTry(c.repo, ['check-ignore', '-q', OWNER_IGNORED], { HOME, XDG_CONFIG_HOME: XDG }).status, 0,
      "control: the owner's ~/.config/git/ignore does not apply under plain git");
    fs.writeFileSync(path.join(c.repo, 'a.txt'), 'a changed\n');
    gitTry(c.repo, ['diff'], { GIT_EXTERNAL_DIFF: extDiff });
    assert.ok(markerLines(c.marker).includes('external-diff'), 'control: GIT_EXTERNAL_DIFF does not run under plain git');
    fs.rmSync(c.marker);

    const injected: Record<string, string> = {
      GIT_DIR: decoy.gitDir, GIT_WORK_TREE: decoy.dir, GIT_COMMON_DIR: decoy.gitDir, GIT_INDEX_FILE: path.join(c.root, 'decoy.index'),
      GIT_OBJECT_DIRECTORY: decoyObjects,
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: path.join(c.root, 'sys-hooks'),
      GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'Injected Env',
      GIT_CONFIG_PARAMETERS: `'core.hookspath'='${path.join(c.root, 'sys-hooks')}' 'user.name'='Injected Params'`,
      GIT_CONFIG_SYSTEM: sysFile, GIT_CONFIG_NOSYSTEM: '0',
      GIT_AUTHOR_NAME: 'Injected Author', GIT_AUTHOR_EMAIL: 'author@injected.invalid',
      GIT_COMMITTER_NAME: 'Injected Committer', GIT_COMMITTER_EMAIL: 'committer@injected.invalid',
      GIT_EXTERNAL_DIFF: extDiff,
      GIT_SSH_COMMAND: markerScript(path.join(c.root, 'env-ssh.sh'), c.marker, 'env-ssh', 1),
    };
    const saved: Record<string, string | undefined> = {};
    for (const k of Object.keys(injected)) { saved[k] = process.env[k]; process.env[k] = injected[k]; }
    let tip = '';
    try {
      const e = envOf(c);
      assert.equal(await ok(e, ['rev-parse', 'HEAD']), c.head);
      assert.equal(await ok(e, ['config', '--get', 'user.name']), 'fleetd');
      await ok(e, ['update-ref', 'refs/heads/from-env-test', 'HEAD']);
      await ok(e, ['diff']);
      await ok(e, ['add', '-A']);
      await ok(e, ['commit', '-q', '-m', 'from the env test']);
      tip = await ok(e, ['rev-parse', 'HEAD']);
      assert.equal(await ok(e, ['log', '-1', '--format=%an <%ae>|%cn <%ce>']), 'fleetd <fleetd@localhost>|fleetd <fleetd@localhost>');
      await ok(e, ['diff', 'HEAD~1', 'HEAD']);
      await git(e, ['ls-remote', 'ssh://127.0.0.1:1/x'], { okCodes: [0, 1, 2, 128, 255] }).catch(() => undefined);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    assert.equal(sh(c.repo, ['rev-parse', 'refs/heads/from-env-test']), c.head, 'the ref went elsewhere');
    assert.equal(gitTry(decoy.dir, ['rev-parse', '--verify', '-q', 'refs/heads/from-env-test']).status, 1, 'the decoy was written');
    assert.equal(fs.existsSync(path.join(c.root, 'decoy.index')), false, 'GIT_INDEX_FILE from process.env was used');
    assert.deepEqual(fs.readdirSync(decoyObjects), [], 'GIT_OBJECT_DIRECTORY from process.env was used');
    assert.equal(sh(c.repo, ['rev-parse', 'HEAD']), tip, 'the commit went elsewhere');
    sh(c.repo, ['cat-file', '-e', `${tip}^{commit}`]);
    assert.equal(sh(c.repo, ['log', '-1', '--format=%an|%cn', tip]), 'fleetd|fleetd');
    assert.ok(sh(c.repo, ['ls-files']).split('\n').includes(OWNER_IGNORED),
      "add -A skipped a name in the owner's ~/.config/git/ignore: HOME or XDG_CONFIG_HOME was inherited");
    assertNoMarkers(c);
  });
});

describe('git(): arguments, codes, input', { timeout: 60_000 }, () => {
  it('runs on the given git dir and work tree', async () => {
    const c = await setup();
    const e = envOf(c);
    assert.equal(await ok(e, ['rev-parse', 'HEAD']), c.head);
    assert.equal(real(await ok(e, ['rev-parse', '--git-dir'])), real(path.join(c.repo, '.git')));
    assert.equal(real(await ok(e, ['rev-parse', '--show-toplevel'])), real(c.repo));
  });

  it('a bare git dir with no work tree', async () => {
    const c = await setup();
    const bare = bareRepo(path.join(c.root, 'bare.git'));
    sh(c.repo, ['push', '-q', bare, 'main']);
    const e = gitEnv(c.p, { gitDir: bare });
    assert.equal(await ok(e, ['rev-parse', '--is-bare-repository']), 'true');
    assert.equal(await ok(e, ['rev-parse', 'refs/heads/main']), c.head);
  });

  it('a code in okCodes resolves with that code; any other exit rejects with git\'s stderr in the message', async () => {
    const c = await setup();
    const e = envOf(c);
    const r = await git(e, ['rev-parse', '--verify', '-q', 'refs/heads/nope'], { okCodes: [0, 1] });
    assert.equal(r.code, 1);
    await assert.rejects(git(e, ['rev-parse', '--verify', 'refs/heads/nope']), (err: Error) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Needed a single revision/);
      return true;
    });
    await assert.rejects(git(e, ['rev-parse', '--verify', '-q', 'refs/heads/nope'], { okCodes: [0] }));
  });

  it('input goes to stdin', async () => {
    const c = await setup();
    const e = envOf(c);
    assert.equal(await ok(e, ['hash-object', '--stdin'], { input: 'hello\n' }), 'ce013625030ba8dba906f756967f9e9ca394464a');
  });
});

describe("git(): hooks in the git dir never run", { timeout: 60_000 }, () => {
  const HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction', 'post-index-change', 'pre-push', 'post-checkout'];

  /**
   * Through fleetd's runner: diff of a tracked change, add, commit, diff of two commits, update-ref,
   * push to and fetch from remote `target` by name (a fresh hook-free bare repo at an absolute path,
   * which the config check allows), worktree add and status.
   */
  async function exercise(c: Ctx, tag: string): Promise<void> {
    const e = envOf(c);
    fs.appendFileSync(path.join(c.repo, 'a.txt'), `${tag}\n`);
    fs.writeFileSync(path.join(c.repo, `${tag}.txt`), `${tag}\n`);
    await ok(e, ['diff']);
    await ok(e, ['add', '-A']);
    await ok(e, ['commit', '-q', '-m', `via fleetd ${tag}`]);
    assert.equal(await ok(e, ['log', '-1', '--format=%an']), 'fleetd', 'a commit through fleetd\'s env is authored fleetd');
    await ok(e, ['diff', 'HEAD~1', 'HEAD']);
    await ok(e, ['update-ref', `refs/heads/${tag}-ref`, 'HEAD']);
    sh(c.repo, ['config', 'remote.target.url', bareRepo(path.join(c.root, `${tag}-target.git`))]);
    await ok(e, ['push', '-q', 'target', `HEAD:refs/heads/${tag}`]);
    await ok(e, ['fetch', '-q', 'target', `refs/heads/${tag}`]);
    await ok(gitEnv(c.p, { gitDir: path.join(c.repo, '.git') }), ['worktree', 'add', '-q', '-b', `${tag}-wt`, path.join(c.root, `${tag}-wt`)]);
    await ok(e, ['status', '--porcelain']);
  }

  it("hooks in the git dir's hooks/ never run", async () => {
    const c = await setup();
    for (const h of HOOKS) plantHook(path.join(c.repo, '.git', 'hooks'), h, c.marker);
    sh(c.repo, ['update-ref', 'refs/heads/control', 'HEAD']);
    assert.ok(markerLines(c.marker).includes('reference-transaction'), 'control: the planted hook does not fire under plain git');
    fs.rmSync(c.marker);
    await exercise(c, 'hooks');
    assertNoMarkers(c);
  });
});

/** A plain-HTTP server answering 401 to everything, recording each Authorization header. */
interface AuthServer { url: string; auths: (string | undefined)[]; close(): Promise<void> }
async function authServer(): Promise<AuthServer> {
  const auths: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    auths.push(req.headers.authorization);
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fleet-test"' });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/x.git`,
    auths,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const basic = (who: string) => `Basic ${Buffer.from(who).toString('base64')}`;

/**
 * One row per thing a repo's config could make git run. `plant` writes it with plain git (and any
 * file it needs); `control`, where git would run it, runs plain git so that it does, and `fires` are
 * the marker lines that control must leave. `key` is what fleetd's refusal must name. `unplant`, when
 * given, removes a plant that makes plain git refuse the repo, before the "ref is absent" check.
 */
interface Row {
  what: string;
  key: RegExp;
  plant(c: Ctx, s: AuthServer): void;
  control?(c: Ctx, s: AuthServer): Promise<unknown>;
  fires?: string[];
  unplant?(c: Ctx): void;
}

const SSH_URL = 'ssh://127.0.0.1:1/x';
const GIT_URL = 'git://127.0.0.1:1/x';

const run = (c: Ctx, args: string[]) => gitAsync(c.repo, args);
const change = (c: Ctx) => fs.appendFileSync(path.join(c.repo, 'a.txt'), 'changed for the control\n');
const attributes = (c: Ctx, line: string) => fs.writeFileSync(path.join(c.repo, '.gitattributes'), `${line}\n`);
const hooksDir = (c: Ctx, name: string) => {
  const dir = path.join(c.root, name);
  plantHook(dir, 'reference-transaction', c.marker);
  return dir;
};

const ROWS: Row[] = [
  {
    what: 'core.hooksPath', key: /core\.hookspath/i,
    plant: (c) => sh(c.repo, ['config', 'core.hooksPath', hooksDir(c, 'repo-hooks')]),
    control: (c) => run(c, ['update-ref', 'refs/heads/control', 'HEAD']), fires: ['reference-transaction'],
  },
  {
    what: 'core.fsmonitor', key: /core\.fsmonitor/i,
    plant: (c) => sh(c.repo, ['config', 'core.fsmonitor', markerScript(path.join(c.root, 'fsm.sh'), c.marker, 'fsmonitor')]),
    control: (c) => run(c, ['status', '--porcelain']), fires: ['fsmonitor'],
  },
  {
    what: 'core.sshCommand', key: /core\.sshcommand/i,
    plant: (c) => sh(c.repo, ['config', 'core.sshCommand', markerScript(path.join(c.root, 'ssh.sh'), c.marker, 'ssh', 1)]),
    control: (c) => run(c, ['ls-remote', SSH_URL]), fires: ['ssh'],
  },
  {
    what: 'core.askPass', key: /core\.askpass/i,
    plant: (c) => {
      const f = path.join(c.root, 'askpass.sh');
      fs.writeFileSync(f, `#!/bin/sh\necho askpass >> '${c.marker}'\necho repo-askpass-secret\n`, { mode: 0o755 });
      sh(c.repo, ['config', 'core.askPass', f]);
    },
    // GIT_TERMINAL_PROMPT=0 is in the control's env and does not stop it.
    control: (c, s) => run(c, ['ls-remote', s.url]), fires: ['askpass'],
  },
  {
    what: 'credential.helper', key: /credential\.helper/i,
    plant: (c) => sh(c.repo, ['config', 'credential.helper', credScript(path.join(c.root, 'cred.sh'), c.marker, 'credential')]),
    control: (c, s) => run(c, ['ls-remote', s.url]), fires: ['credential'],
  },
  {
    what: 'commit.gpgSign with gpg.program', key: /commit\.gpgsign|gpg\.program/i,
    plant: (c) => {
      sh(c.repo, ['config', 'commit.gpgSign', 'true']);
      sh(c.repo, ['config', 'gpg.program', markerScript(path.join(c.root, 'gpg.sh'), c.marker, 'gpg', 1)]);
    },
    control: (c) => run(c, ['commit', '-q', '--allow-empty', '-m', 'control']), fires: ['gpg'],
  },
  {
    what: 'diff.external', key: /diff\.external/i,
    plant: (c) => sh(c.repo, ['config', 'diff.external', markerScript(path.join(c.root, 'diff-ext.sh'), c.marker, 'diff-external')]),
    control: (c) => { change(c); return run(c, ['diff']); }, fires: ['diff-external'],
  },
  {
    what: '.gitattributes diff=x with diff.x.command', key: /diff\.x\.command/i,
    plant: (c) => {
      attributes(c, 'a.txt diff=x');
      sh(c.repo, ['config', 'diff.x.command', markerScript(path.join(c.root, 'diff-cmd.sh'), c.marker, 'diff-command')]);
    },
    control: (c) => { change(c); return run(c, ['diff']); }, fires: ['diff-command'],
  },
  {
    what: 'diff.x.textconv', key: /diff\.x\.textconv/i,
    plant: (c) => {
      attributes(c, 'a.txt diff=x');
      sh(c.repo, ['config', 'diff.x.textconv', markerScript(path.join(c.root, 'textconv.sh'), c.marker, 'textconv')]);
    },
    control: (c) => { change(c); return run(c, ['diff']); }, fires: ['textconv'],
  },
  {
    what: 'filter.x.clean', key: /filter\.x\.clean/i,
    plant: (c) => {
      attributes(c, 'a.txt filter=x');
      sh(c.repo, ['config', 'filter.x.clean', markerScript(path.join(c.root, 'clean.sh'), c.marker, 'filter-clean')]);
    },
    control: (c) => { change(c); return run(c, ['add', 'a.txt']); }, fires: ['filter-clean'],
  },
  {
    what: 'merge.x.driver', key: /merge\.x\.driver/i,
    plant: (c) => {
      attributes(c, 'a.txt merge=x');
      sh(c.repo, ['config', 'merge.x.driver', `${markerScript(path.join(c.root, 'merge.sh'), c.marker, 'merge-driver')} %O %A %B`]);
    },
    control: async (c) => {
      commit(c.repo, {}, 'attributes on main'); // so .gitattributes stays when switching back to main
      sh(c.repo, ['checkout', '-q', '-b', 'side']);
      commit(c.repo, { 'a.txt': 'side\n' }, 'side');
      sh(c.repo, ['checkout', '-q', 'main']);
      commit(c.repo, { 'a.txt': 'main\n' }, 'main');
      return run(c, ['merge', '-q', '-m', 'control', 'side']);
    },
    fires: ['merge-driver'],
  },
  {
    what: 'remote.<name>.uploadpack and receivepack', key: /remote\.target\.(uploadpack|receivepack)/i,
    plant: (c) => {
      sh(c.repo, ['config', 'remote.target.url', bareRepo(path.join(c.root, 'target.git'))]);
      sh(c.repo, ['config', 'remote.target.uploadpack', markerScript(path.join(c.root, 'upload-pack.sh'), c.marker, 'uploadpack')]);
      sh(c.repo, ['config', 'remote.target.receivepack', markerScript(path.join(c.root, 'receive-pack.sh'), c.marker, 'receivepack')]);
    },
    control: async (c) => {
      await run(c, ['push', '-q', 'target', 'HEAD:refs/heads/control']);
      return run(c, ['fetch', '-q', 'target', 'refs/heads/main']);
    },
    fires: ['receivepack', 'uploadpack'],
  },
  {
    what: 'core.gitProxy', key: /core\.gitproxy/i,
    plant: (c) => sh(c.repo, ['config', 'core.gitProxy', markerScript(path.join(c.root, 'git-proxy.sh'), c.marker, 'gitproxy', 1)]),
    control: (c) => run(c, ['ls-remote', GIT_URL]), fires: ['gitproxy'],
  },
  {
    what: 'protocol.ext.allow with an ext:: remote', key: /protocol\.ext\.allow|remote\.evil\.url/i,
    plant: (c) => {
      sh(c.repo, ['config', 'protocol.ext.allow', 'always']);
      sh(c.repo, ['config', 'remote.evil.url', `ext::${markerScript(path.join(c.root, 'ext.sh'), c.marker, 'ext')}`]);
    },
    control: (c) => run(c, ['ls-remote', 'evil']), fires: ['ext'],
  },
  {
    // The control allows ext on its own command line (the repo-config allowance is the row above):
    // the plant is the rewrite of an innocent URL to a command.
    what: 'url.<ext::...>.insteadOf', key: /insteadof/i,
    plant: (c) => sh(c.repo, ['config', `url.ext::${markerScript(path.join(c.root, 'ext-rewrite.sh'), c.marker, 'ext-rewrite')}.insteadOf`, 'https://evil.invalid/x']),
    control: (c) => run(c, ['-c', 'protocol.ext.allow=always', 'ls-remote', 'https://evil.invalid/x']), fires: ['ext-rewrite'],
  },
  {
    what: 'a remote url that is neither https://github.com/ nor an absolute path', key: /remote\.other\.url/i,
    plant: (c) => sh(c.repo, ['config', 'remote.other.url', 'http://127.0.0.1:1/other.git']),
  },
  {
    // No control: git never lets an alias shadow a builtin; the key is refused all the same.
    what: 'alias.status', key: /alias\.status/i,
    plant: (c) => sh(c.repo, ['config', 'alias.status', `!${markerScript(path.join(c.root, 'alias.sh'), c.marker, 'alias')}`]),
  },
  {
    // The included file lives in the work tree, where a worker could write it.
    what: 'include.path', key: /include\.path|evil\.cfg/i,
    plant: (c) => {
      fs.writeFileSync(path.join(c.repo, 'evil.cfg'), `[core]\n\thooksPath = ${hooksDir(c, 'included-hooks')}\n`);
      sh(c.repo, ['config', 'include.path', path.join(c.repo, 'evil.cfg')]);
    },
    control: (c) => run(c, ['update-ref', 'refs/heads/control', 'HEAD']), fires: ['reference-transaction'],
  },
  {
    // The included file's origin is outside the allowed three; git lists the includeIf key first.
    what: 'includeIf', key: /includeif|evil-if\.cfg/i,
    plant: (c) => {
      fs.writeFileSync(path.join(c.repo, 'evil-if.cfg'), `[core]\n\thooksPath = ${hooksDir(c, 'included-if-hooks')}\n`);
      fs.appendFileSync(path.join(c.repo, '.git', 'config'), `[includeIf "gitdir:${c.repo}/"]\n\tpath = ${path.join(c.repo, 'evil-if.cfg')}\n`);
    },
    control: (c) => run(c, ['update-ref', 'refs/heads/control', 'HEAD']), fires: ['reference-transaction'],
  },
  // Value-pinned keys (owner's ruling 2026-10-20 18:15): only the value fleetd writes is allowed.
  {
    what: 'receive.denynonfastforwards=false', key: /receive\.denynonfastforwards/i,
    plant: (c) => sh(c.repo, ['config', 'receive.denyNonFastforwards', 'false']),
  },
  {
    // git reads `yes` as true, but the pin compares the stored spelling.
    what: 'receive.denynonfastforwards=yes', key: /receive\.denynonfastforwards/i,
    plant: (c) => sh(c.repo, ['config', 'receive.denyNonFastforwards', 'yes']),
  },
  // core.sharedrepository is refused at any value (REMOTE-HELPER decision 4): `1` was the old pin.
  {
    what: 'core.sharedrepository=0', key: /core\.sharedrepository/i,
    plant: (c) => sh(c.repo, ['config', 'core.sharedRepository', '0']),
  },
  {
    what: 'core.sharedrepository=1 (what --shared=group writes)', key: /core\.sharedrepository/i,
    plant: (c) => sh(c.repo, ['config', 'core.sharedRepository', '1']),
  },
  {
    what: 'core.sharedrepository=group', key: /core\.sharedrepository/i,
    plant: (c) => sh(c.repo, ['config', 'core.sharedRepository', 'group']),
  },
  {
    // git reads worktree config even at repositoryformatversion 0 (checked with git 2.53).
    what: 'extensions.worktreeconfig=true with a config.worktree', key: /extensions\.worktreeconfig|config\.worktree/i,
    plant: (c) => {
      sh(c.repo, ['config', 'extensions.worktreeConfig', 'true']);
      fs.writeFileSync(path.join(c.repo, '.git', 'config.worktree'), `[core]\n\thooksPath = ${hooksDir(c, 'worktree-hooks')}\n`);
    },
    control: (c) => run(c, ['update-ref', 'refs/heads/control', 'HEAD']), fires: ['reference-transaction'],
  },
  {
    // The key alone, no config.worktree: only the "no other extensions.*" rule refuses it (the row
    // above is also refused by the origin check). No control: nothing runs, plain update-ref succeeds.
    what: 'extensions.worktreeconfig=true alone', key: /extensions\.worktreeconfig/i,
    plant: (c) => sh(c.repo, ['config', 'extensions.worktreeConfig', 'true']),
  },
  {
    // No control: git itself refuses the repo ("invalid value for 'extensions.objectformat'").
    what: 'extensions.objectformat=sha512', key: /extensions\.objectformat/i,
    plant: (c) => sh(c.repo, ['config', 'extensions.objectFormat', 'sha512']),
    unplant: (c) => sh(c.root, ['config', '--file', path.join(c.repo, '.git', 'config'), '--unset', 'extensions.objectformat']),
  },
];

describe("git(): a repo config holding anything fleetd did not write is refused, and nothing runs (G98)", { timeout: 60_000 }, () => {
  let server: AuthServer;
  before(async () => { server = await authServer(); });
  after(async () => { await server.close(); });

  for (const row of ROWS) {
    it(`${row.what} → refused, naming the key`, async () => {
      const c = await setup();
      // One clean command first, on the env the refused call reuses: a runner that checks the config
      // once per env or git dir and caches the answer must still see the plant.
      const e = envOf(c);
      await ok(e, ['rev-parse', 'HEAD']);
      row.plant(c, server);
      if (row.control) {
        await row.control(c, server);
        for (const tag of row.fires ?? []) assert.ok(markerLines(c.marker).includes(tag), `control: ${tag} does not run under plain git`);
        fs.rmSync(c.marker, { force: true });
      }
      await assert.rejects(git(e, ['update-ref', 'refs/heads/x', 'HEAD']), (err: Error) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, row.key);
        return true;
      });
      row.unplant?.(c);
      assert.equal(gitTry(c.repo, ['rev-parse', '--verify', '-q', 'refs/heads/x']).status, 1, 'the refused command ran: refs/heads/x exists');
      assertNoMarkers(c);
    });
  }

  it('a config holding only what fleetd writes runs', async () => {
    const c = await setup();
    sh(c.repo, ['config', 'core.ignorecase', 'false']);
    sh(c.repo, ['config', 'core.symlinks', 'true']);
    // The value-pinned keys at the values fleetd writes (no core.sharedRepository: decision 4).
    sh(c.repo, ['config', 'receive.denyNonFastforwards', 'true']);
    sh(c.repo, ['config', 'core.repositoryformatversion', '1']);
    sh(c.repo, ['config', 'extensions.objectFormat', 'sha1']);
    sh(c.repo, ['config', 'remote.origin.url', 'https://github.com/Acme/widget.git']);
    sh(c.repo, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    sh(c.repo, ['config', 'remote.fleet.url', path.join(c.root, 'clone.git')]);
    sh(c.repo, ['config', 'remote.fleet.pushurl', path.join(c.root, 'clone.git')]);
    await ok(envOf(c), ['update-ref', 'refs/heads/x', 'HEAD']);
    assert.equal(sh(c.repo, ['rev-parse', 'refs/heads/x']), c.head);
    assertNoMarkers(c);
  });

  it('a bare clone as fleetd writes it runs, sha1 and sha256 (G98; DESIGN §2b; REMOTE-HELPER decision 4)', async () => {
    const c = await setup();
    for (const format of ['sha1', 'sha256'] as const) {
      const src = scaf(path.join(c.root, `src-${format}`), { objectFormat: format });
      const bare = path.join(c.root, `clone-${format}.git`);
      fs.mkdirSync(bare);
      // As fleetd creates it (seams "What moves"): no --shared, no template, then denyNonFastforwards.
      sh(bare, ['init', '-q', '--bare', '--template=', `--object-format=${format}`, '--initial-branch=main']);
      assert.equal(gitTry(bare, ['config', '--get', 'receive.denyNonFastforwards']).status, 1, 'harness: plain git init --bare wrote denyNonFastforwards');
      assert.equal(gitTry(bare, ['config', '--get', 'core.sharedRepository']).status, 1, 'harness: git init --bare without --shared wrote core.sharedRepository');
      sh(bare, ['config', 'receive.denyNonFastforwards', 'true']);
      sh(bare, ['fetch', '-q', src.dir, 'main:refs/heads/main']);
      const e = gitEnv(c.p, { gitDir: bare });
      assert.equal(await ok(e, ['rev-parse', 'refs/heads/main']), src.head);
      assert.equal(await ok(e, ['rev-parse', '--show-object-format']), format);
    }
    assertNoMarkers(c);
  });
});

describe('git(): transports on a clean config', { timeout: 60_000 }, () => {
  it('ssh://, git:// and ext:: are refused at once; push and fetch by local path work', async () => {
    const c = await setup();
    const e = envOf(c);
    for (const url of [SSH_URL, GIT_URL, 'ext::/bin/echo']) {
      const t0 = Date.now();
      await assert.rejects(git(e, ['ls-remote', url]), Error, `${url} was not refused`);
      assert.ok(Date.now() - t0 < 10_000, `${url} took ${Date.now() - t0} ms to refuse`);
    }
    const bare = bareRepo(path.join(c.root, 'local.git'));
    await ok(e, ['push', '-q', bare, 'HEAD:refs/heads/pushed']);
    assert.equal(sh(bare, ['rev-parse', 'refs/heads/pushed']), c.head);
    await ok(e, ['fetch', '-q', bare, 'refs/heads/pushed:refs/heads/fetched']);
    assert.equal(sh(c.repo, ['rev-parse', 'refs/heads/fetched']), c.head);
    assertNoMarkers(c);
  });
});

describe("git(): the worktree's .git file is never trusted (DESIGN §4 Commits)", { timeout: 60_000 }, () => {
  it('a rewritten .git file pointing at a decoy repo is ignored; the given git dir is used', async () => {
    const c = await setup();
    const bare = bareRepo(path.join(c.root, 'clone.git'));
    sh(c.repo, ['push', '-q', bare, 'main']);
    const wt = path.join(c.root, 'wt');
    sh(bare, ['worktree', 'add', '-q', '-b', 'fleet/1', wt, 'main']);
    const wtGitDir = path.join(bare, 'worktrees', 'wt');
    assert.ok(fs.statSync(wtGitDir).isDirectory(), 'harness: per-worktree git dir');

    const decoy = scaf(path.join(c.root, 'decoy'), { files: { 'decoy.txt': 'decoy\n' } });
    for (const h of ['reference-transaction', 'post-index-change', 'pre-commit', 'post-commit'])
      plantHook(path.join(decoy.gitDir, 'hooks'), h, c.marker);
    sh(decoy.dir, ['config', 'core.fsmonitor', markerScript(path.join(c.root, 'decoy-fsm.sh'), c.marker, 'fsmonitor')]);
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${decoy.gitDir}\n`);
    assert.equal(sh(wt, ['rev-parse', 'HEAD']), decoy.head, 'control: plain git in the worktree follows the rewritten .git file');
    gitTry(wt, ['status', '--porcelain']);
    assert.ok(markerLines(c.marker).length > 0, 'control: the decoy\'s plants fire');
    fs.rmSync(c.marker);
    const decoyRefs = sh(decoy.dir, ['for-each-ref']);

    const e = gitEnv(c.p, { gitDir: wtGitDir, workTree: wt });
    assert.equal(await ok(e, ['rev-parse', 'HEAD']), c.head);
    assert.equal(await ok(e, ['symbolic-ref', 'HEAD']), 'refs/heads/fleet/1');
    assert.equal(real(await ok(e, ['rev-parse', '--git-common-dir'])), real(bare));
    fs.writeFileSync(path.join(wt, 'work.txt'), 'work\n');
    await ok(e, ['status', '--porcelain']);
    await ok(e, ['add', '-A']);
    await ok(e, ['commit', '-q', '-m', 'on the real branch']);
    const tip = await ok(e, ['rev-parse', 'HEAD']);
    assert.notEqual(tip, c.head);
    assert.equal(sh(bare, ['rev-parse', 'refs/heads/fleet/1']), tip, 'the commit went to the real git dir');
    assert.equal(sh(decoy.dir, ['for-each-ref']), decoyRefs, 'the decoy was written');
    assertNoMarkers(c);
  });

  it('the process cwd is irrelevant: inside an unrelated repo, git() still uses the given git dir', async () => {
    const c = await setup();
    const other = scaf(path.join(c.root, 'other'), { files: { 'o.txt': 'other\n' } });
    plantHook(path.join(other.gitDir, 'hooks'), 'reference-transaction', c.marker);
    const cwd = process.cwd();
    process.chdir(other.dir);
    try {
      const e = envOf(c);
      assert.equal(await ok(e, ['rev-parse', 'HEAD']), c.head);
      await ok(e, ['update-ref', 'refs/heads/cwd-test', 'HEAD']);
    } finally {
      process.chdir(cwd);
    }
    assert.equal(sh(c.repo, ['rev-parse', 'refs/heads/cwd-test']), c.head);
    assert.equal(gitTry(other.dir, ['rev-parse', '--verify', '-q', 'refs/heads/cwd-test']).status, 1);
    assertNoMarkers(c);
  });
});

/** SIGKILLs every descendant of this process (a git left waiting on a prompt would keep the file alive). */
function killDescendants(): void {
  const parent = new Map<number, number>();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      parent.set(Number(d), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
    } catch {
      // gone
    }
  }
  const mine = new Set([process.pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, pp] of parent) if (!mine.has(pid) && mine.has(pp)) { mine.add(pid); grew = true; }
  }
  mine.delete(process.pid);
  for (const pid of mine) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
}

describe('git(): no prompts, no owner credentials', { timeout: 60_000 }, () => {
  it("an HTTP remote that asks for credentials gets none (no owner helper, no process askpass, no ~/.netrc), and the call settles", async () => {
    const c = await setup();
    const s = await authServer();
    const { url, auths } = s;
    try {
      // Controls under plain git (async: the server is in this process). The owner's global
      // credential.helper answers when global config is read.
      await gitAsync(c.repo, ['ls-remote', url], { HOME, XDG_CONFIG_HOME: XDG, GIT_CONFIG_GLOBAL: undefined as unknown as string });
      assert.ok(markerLines(HOME_MARKER).includes('global-credential'), "control: the owner's credential.helper does not run under plain git");
      assert.ok(auths.includes(basic('owner:owner-secret')), `control: the owner helper's answer was not sent: ${auths.join(', ')}`);
      fs.rmSync(HOME_MARKER);
      auths.length = 0;
      // The process HOME's ~/.netrc is sent.
      await gitAsync(c.repo, ['ls-remote', url], { HOME });
      assert.ok(auths.includes(basic('owner:netrc-secret')), `control: ~/.netrc is not sent under plain git: ${auths.join(', ')}`);
      auths.length = 0;
      assert.deepEqual(markerLines(HOME_MARKER), [], 'harness: the ~/.netrc control ran the owner\'s global config');
      // The process's GIT_ASKPASS and SSH_ASKPASS (one script, answering "leaked") run.
      for (const k of ['GIT_ASKPASS', 'SSH_ASKPASS']) {
        await gitAsync(c.repo, ['ls-remote', url], { [k]: ASKPASS });
        assert.ok(markerLines(HOME_MARKER).includes('process-askpass'), `control: ${k} does not run under plain git`);
        assert.ok(auths.includes(basic('leaked:leaked')), `control: the ${k} answer was not sent: ${auths.join(', ')}`);
        fs.rmSync(HOME_MARKER);
        auths.length = 0;
      }

      // fleetd's -c set allows file and https only; the test re-allows http on its own command line
      // to reach this plain-HTTP server.
      let timer: NodeJS.Timeout | undefined;
      const r = await Promise.race([
        git(envOf(c), ['-c', 'protocol.http.allow=always', 'ls-remote', url], { okCodes: [0, 1, 2, 128] }).then((v) => v.code, () => -1),
        new Promise<'hung'>((res) => { timer = setTimeout(() => res('hung'), 15_000); }),
      ]);
      clearTimeout(timer);
      if (r === 'hung') killDescendants();
      assert.notEqual(r, 'hung', 'git waited on a prompt');
      assert.notEqual(r, 0, 'ls-remote against a 401 succeeded');
    } finally {
      await s.close();
    }
    assert.ok(auths.length > 0, 'harness: the server saw a request');
    assert.deepEqual(auths.filter((a) => a !== undefined), [], "credentials were sent (the owner's helper, a process askpass or ~/.netrc)");
    assertNoMarkers(c);
  });
});
