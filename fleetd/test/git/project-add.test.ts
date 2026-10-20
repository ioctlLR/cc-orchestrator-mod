// Sub-item 2a: `projectAdd` (STEP-2-PLAN §2.3, §3 2a, §6 G33, G42, G43; DESIGN §2b Projects, §12).
//
// In-process against real git on temp repos. The CLI's flags, defaults and exit codes are in
// test/cli/project-add.test.ts.
//
// Seams: `projectAdd({ checkout, account, source?, org?, paths, configDir })` → `{ key, clone }` from
// `src/git/project-add.ts` (§2.3); it rejects with an Error on a refusal, whose message names the
// problem (each refusal test matches one keyword, case-insensitively). `paths` comes from
// `src/daemon/paths.ts`, whose optional `PathArgs.projects` (G42) defaults to `<state>/projects`
// (pinned in test/daemon/paths.test.ts; the CLI's no-flag default is computed in `src/daemon/args.ts`,
// G77); these tests pass `<state>/projects`. The clone lands at `<paths.projects>/<key>`.
//
// Rules pinned here that DESIGN.md, G33 and G42 leave implicit:
//   - the stored `checkout` is the realpath of the checkout's top (G33); a symlinked path is resolved.
//     A path inside a checkout is either refused or stored as the top's realpath (both accepted).
//   - the checkout must be on a branch: a detached HEAD is refused (there is no branch to push).
//   - the key: `--source`/`--org` when both are given (either one alone is refused); else from `remote.origin.url` when it names
//     github.com (https, ssh:// or scp form, `.git` optional) → `GitHub/<org>/<repo>`; else
//     `local/<os.userInfo().username>/<basename of the checkout>`. Every part must match the config
//     loader's project-name rule (letters, digits, '.', '_', '-'): a checkout named "my widget" is refused.
//     `--source` is `local` or `GitHub` only.
//   - the project file `<config>/projects/<key>.json` passes `ProjectSchema` (a strict object), names the
//     account, the checkout, and `forge_remote` when the key came from a GitHub origin (it names
//     <org>/<repo>; its exact URL form is not pinned) and none when the checkout has no origin.
//   - the account must have `<config>/accounts/<account>.json`, else refused (the loader would drop the
//     project).
//   - the clone is bare, `core.sharedRepository` reads `1` (what `--shared=group` writes), and every dir in
//     it is setgid and group rwx; it holds the checkout's current branch at the checkout's HEAD and no
//     other branch (fetched once, from the checkout's path); it has no runnable hook (only `*.sample`, or
//     no hooks dir), whatever the owner's `init.templateDir` says.
//   - G98: `projectAdd` never runs fleetd's `git()` against the owner's checkout (its config is the
//     owner's, and git() would refuse it); the clone fetches the current branch from the checkout path,
//     and `remote add fleet` runs as the owner with plain git. G76: whatever the checkout's config holds
//     (filter.lfs.clean, diff.x.textconv, merge.x.driver, branch.main.*, pull.rebase), the add succeeds,
//     none of it runs, and the clone's `config --list --local` holds only what G98 allows
//     (`core.{filemode,bare,logallrefupdates,ignorecase,symlinks,precomposeunicode}`,
//     `remote.<n>.{url,fetch,pushurl}` with an https GitHub or absolute-path url, and the value-pinned
//     keys of the owner's ruling 2026-10-20 18:15: `core.sharedrepository=1`,
//     `receive.denynonfastforwards=true`, `core.repositoryformatversion` 0 or 1,
//     `extensions.objectformat` sha1 or sha256, no other `extensions.*`), so
//     `git(gitEnv(p, { gitDir: clone }), ['rev-parse', 'HEAD'])` runs.
//   - the clone keeps `receive.denyNonFastforwards=true` (DESIGN §2b): a force-push to `fleet` is refused.
//   - a sha256 checkout gets a sha256 clone (a sha1 clone cannot fetch from it), which the same
//     allowlist accepts and git() runs on.
//   - the checkout gets remote `fleet` whose URL is the clone's path; plain `git push fleet <branch>` from
//     the checkout then works.
//   - re-adding is idempotent: the same `{ key, clone }`, the project file byte-identical, one `fleet` URL;
//     the clone's branch is not moved by a re-add (the fetch happens once; later pushes are the owner's,
//     DESIGN §2b "The owner pushes").
//   - a refusal writes nothing: no project file, no clone, the checkout's git config byte-identical. That
//     includes an existing `fleet` remote with another URL, and a non-repo already at `<projects>/<key>`
//     (left as it was).
//   - nothing runs from the checkout's hooks or config (pre-push, reference-transaction,
//     post-index-change, core.fsmonitor) or the owner's global config, and the owner's `~/.gitconfig` and
//     `~/.config/git/config` are byte-identical afterwards (no safe.directory or anything else added).
//
// Left open: the repo part when a non-GitHub origin's basename differs from the checkout's (these
// tests keep them equal).
//
// Until src/git/project-add.ts exists this file fails to import.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectAdd } from '../../src/git/project-add.ts';
import { git } from '../../src/git/run.ts';
import { gitEnv } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { ProjectSchema } from '../../src/config/schemas.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { scaf, sh, gitTry, commit, bareRepo, plantHook, markerScript, markerLines } from '../helpers/git-repo.ts';

const FIXTURE_ACCOUNT = path.resolve(import.meta.dirname, '..', 'fixtures', 'config', 'basic', 'accounts', 'owner.json');
const USER = os.userInfo().username;

// ---- a hostile owner HOME for the whole file ----

const HOME_ROOT = tmpDir('fleetd-padd-home-');
const HOME = path.join(HOME_ROOT, 'home');
const XDG = path.join(HOME, '.config');
const HOME_MARKER = path.join(HOME_ROOT, 'HOME-MARKER');
const GLOBAL_FILES = [path.join(HOME, '.gitconfig'), path.join(XDG, 'git', 'config')];
const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
let globalBytes: string[] = [];

before(() => {
  fs.mkdirSync(path.join(XDG, 'git'), { recursive: true });
  const hooks = path.join(HOME, 'hooks');
  const template = path.join(HOME, 'template');
  for (const h of ['pre-push', 'reference-transaction', 'post-index-change', 'pre-receive', 'update', 'post-receive', 'post-update', 'post-checkout']) {
    plantHook(hooks, h, HOME_MARKER);
    plantHook(path.join(template, 'hooks'), h, HOME_MARKER);
  }
  const fsm = markerScript(path.join(HOME, 'fsm.sh'), HOME_MARKER, 'global-fsmonitor');
  const body = [
    '[user]', '\tname = Owner Person', '\temail = owner@home.invalid',
    '[core]', `\thooksPath = ${hooks}`, `\tfsmonitor = ${fsm}`,
    '[init]', `\ttemplateDir = ${template}`,
    '[safe]', '\tdirectory = /somewhere/else',
    '',
  ].join('\n');
  for (const f of GLOBAL_FILES) fs.writeFileSync(f, body);
  globalBytes = GLOBAL_FILES.map((f) => fs.readFileSync(f, 'utf8'));
  process.env.HOME = HOME;
  process.env.XDG_CONFIG_HOME = XDG;
  // Harness check: plain git reading this global config copies the template's hooks into a new repo.
  const probe = path.join(HOME_ROOT, 'probe.git');
  gitTry(HOME_ROOT, ['init', '-q', '--bare', probe], { HOME, XDG_CONFIG_HOME: XDG, GIT_CONFIG_GLOBAL: undefined as unknown as string });
  assert.ok(fs.existsSync(path.join(probe, 'hooks', 'pre-receive')), 'harness: init.templateDir not honoured by plain git');
  fs.rmSync(HOME_MARKER, { force: true }); // the probe's own reference-transaction
});

after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ---- per-test setup ----

interface Ctx { root: string; p: Paths; configDir: string; checkout: string; head: string; marker: string }

function setup(o: { name?: string; origin?: string; account?: boolean; objectFormat?: 'sha256' } = {}): Ctx {
  const root = tmpDir();
  const configDir = path.join(root, 'config');
  fs.mkdirSync(path.join(configDir, 'accounts'), { recursive: true });
  if (o.account !== false) fs.copyFileSync(FIXTURE_ACCOUNT, path.join(configDir, 'accounts', 'owner.json'));
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const p = paths({ stateDir: state, configDir, socket: path.join(root, 'run', 'fleetd.sock'), projects: path.join(state, 'projects') });
  const r = scaf(path.join(root, 'src', o.name ?? 'widget'), { files: { 'a.txt': 'a\n' }, origin: o.origin, objectFormat: o.objectFormat });
  sh(r.dir, ['branch', 'feature']);
  commit(r.dir, { 'b.txt': 'b\n' }, 'second on main');
  return { root, p, configDir, checkout: r.dir, head: sh(r.dir, ['rev-parse', 'HEAD']), marker: path.join(root, 'MARKER') };
}

const add = (c: Ctx, o: { checkout?: string; account?: string; source?: string; org?: string } = {}) =>
  projectAdd({ checkout: o.checkout ?? c.checkout, account: o.account ?? 'owner', source: o.source, org: o.org, paths: c.p, configDir: c.configDir });

const projectFile = (c: Ctx, key: string) => path.join(c.configDir, 'projects', `${key}.json`);
const cloneFor = (c: Ctx, key: string) => path.join(c.p.projects, ...key.split('/'));

function readProject(c: Ctx, key: string): { account: string; checkout?: string; forge_remote?: string } {
  const v = JSON.parse(fs.readFileSync(projectFile(c, key), 'utf8'));
  const r = ProjectSchema.safeParse(v);
  assert.ok(r.success, `the project file fails ProjectSchema: ${JSON.stringify(v)}`);
  return v;
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile());
}

function dirsUnder(dir: string): string[] {
  return [dir, ...(fs.readdirSync(dir, { recursive: true }) as string[]).map((f) => path.join(dir, f)).filter((f) => fs.lstatSync(f).isDirectory())];
}

function assertNothingWritten(c: Ctx, configBefore: string): void {
  assert.deepEqual(filesUnder(path.join(c.configDir, 'projects')), [], 'a project file was written');
  assert.deepEqual(filesUnder(c.p.projects), [], 'a clone was created');
  assert.equal(fs.readFileSync(path.join(c.checkout, '.git', 'config'), 'utf8'), configBefore, "the checkout's git config changed");
}

function assertOwnerUntouched(c: Ctx): void {
  assert.deepEqual(markerLines(HOME_MARKER), [], `the owner's global config ran: ${markerLines(HOME_MARKER).join(', ')}`);
  assert.deepEqual(markerLines(c.marker), [], `the checkout's hooks or config ran: ${markerLines(c.marker).join(', ')}`);
  assert.deepEqual(GLOBAL_FILES.map((f) => fs.readFileSync(f, 'utf8')), globalBytes, "the owner's global git config changed");
}

const configOf = (c: Ctx) => fs.readFileSync(path.join(c.checkout, '.git', 'config'), 'utf8');

describe('projectAdd: a checkout with no origin', { timeout: 60_000 }, () => {
  it('local/<user>/<repo>: project file, bare shared clone with the current branch only, remote fleet', async () => {
    const c = setup();
    const r = await add(c);
    const key = `local/${USER}/widget`;
    assert.equal(r.key, key);
    assert.equal(r.clone, cloneFor(c, key));

    const proj = readProject(c, key);
    assert.equal(proj.account, 'owner');
    assert.equal(proj.checkout, fs.realpathSync(c.checkout));
    assert.equal(proj.forge_remote, undefined, 'a checkout with no origin has no forge remote');

    assert.equal(sh(r.clone, ['rev-parse', '--is-bare-repository']), 'true');
    assert.equal(sh(r.clone, ['config', '--get', 'core.sharedRepository']), '1', 'core.sharedRepository is not 1 (group)');
    assert.equal(sh(r.clone, ['config', '--get', 'receive.denyNonFastforwards']), 'true', 'the clone allows force-pushes (DESIGN §2b)');
    for (const d of dirsUnder(r.clone)) {
      const mode = fs.statSync(d).mode;
      assert.equal(mode & 0o2070, 0o2070, `${d} is ${(mode & 0o7777).toString(8)}: want setgid and group rwx`);
    }
    assert.equal(sh(r.clone, ['rev-parse', 'refs/heads/main']), c.head);
    assert.deepEqual(sh(r.clone, ['for-each-ref', '--format=%(refname)', 'refs/heads/']).split('\n'), ['refs/heads/main'], 'only the current branch is pushed');

    assert.equal(sh(c.checkout, ['remote', 'get-url', 'fleet']), r.clone);
    const next = commit(c.checkout, { 'c.txt': 'c\n' }, 'third');
    sh(c.checkout, ['push', '-q', 'fleet', 'main']);
    assert.equal(sh(r.clone, ['rev-parse', 'refs/heads/main']), next, 'plain git push fleet does not work afterwards');
    // Nobody force-pushes to fleet (DESIGN §2b, ruled 2026-10-20).
    sh(c.checkout, ['commit', '-q', '--amend', '-m', 'third, rewritten']);
    assert.notEqual(gitTry(c.checkout, ['push', '-q', '--force', 'fleet', 'main']).status, 0, 'a force-push to fleet was accepted');
    assert.equal(sh(r.clone, ['rev-parse', 'refs/heads/main']), next, 'a force-push moved the clone\'s branch');
    assertOwnerUntouched(c);
  });

  it('the current branch is the one pushed, whatever its name', async () => {
    const c = setup();
    sh(c.checkout, ['checkout', '-q', 'feature']);
    const r = await add(c);
    assert.equal(sh(r.clone, ['rev-parse', 'refs/heads/feature']), sh(c.checkout, ['rev-parse', 'feature']));
    assert.deepEqual(sh(r.clone, ['for-each-ref', '--format=%(refname)', 'refs/heads/']).split('\n'), ['refs/heads/feature']);
  });

  it('a symlinked path stores the realpath (G33)', async () => {
    const c = setup();
    const links = path.join(c.root, 'links');
    fs.mkdirSync(links);
    fs.symlinkSync(c.checkout, path.join(links, 'w'));
    const r = await add(c, { checkout: path.join(links, 'w') });
    assert.equal(r.key, `local/${USER}/widget`, 'the repo name comes from the realpath');
    assert.equal(readProject(c, r.key).checkout, fs.realpathSync(c.checkout));
  });

  it('a path inside a checkout is refused, or stored as the top (G33)', async () => {
    const c = setup();
    const sub = path.join(c.checkout, 'sub');
    fs.mkdirSync(sub);
    const before = configOf(c);
    let r: { key: string; clone: string };
    try {
      r = await add(c, { checkout: sub });
    } catch (err) {
      assert.match((err as Error).message, /top|inside|root/i);
      assertNothingWritten(c, before);
      return;
    }
    assert.equal(readProject(c, r.key).checkout, fs.realpathSync(c.checkout));
  });

  it("writes <state>/gitconfig and leaves the owner's config and hooks alone", async () => {
    const c = setup();
    for (const h of ['pre-push', 'reference-transaction', 'post-index-change', 'post-checkout'])
      plantHook(path.join(c.checkout, '.git', 'hooks'), h, c.marker);
    sh(c.checkout, ['config', 'core.fsmonitor', markerScript(path.join(c.root, 'fsm.sh'), c.marker, 'fsmonitor')]);
    sh(c.checkout, ['update-ref', 'refs/heads/control', 'HEAD']);
    gitTry(c.checkout, ['status', '--porcelain']);
    assert.ok(markerLines(c.marker).includes('reference-transaction') && markerLines(c.marker).includes('fsmonitor'), 'control: plants fire under plain git');
    sh(c.checkout, ['update-ref', '-d', 'refs/heads/control']);
    fs.rmSync(c.marker);

    const r = await add(c);
    assert.ok(fs.existsSync(c.p.gitconfig), '<state>/gitconfig not written');
    const hooks = path.join(r.clone, 'hooks');
    const runnable = fs.existsSync(hooks) ? fs.readdirSync(hooks).filter((f) => !f.endsWith('.sample')) : [];
    assert.deepEqual(runnable, [], `the clone has runnable hooks: ${runnable.join(', ')}`);
    assertOwnerUntouched(c);
  });
});

/** G98's allowlist for a repo's own config (`config --list --local` lines, keys lowercased by git). */
const CORE_KEYS = new Set(['filemode', 'bare', 'logallrefupdates', 'ignorecase', 'symlinks', 'precomposeunicode']);
/** Value-pinned keys (owner's ruling 2026-10-20 18:15), compared as git lists the stored value. */
const PINNED: Record<string, readonly string[]> = {
  'core.sharedrepository': ['1'],
  'receive.denynonfastforwards': ['true'],
  'core.repositoryformatversion': ['0', '1'],
  'extensions.objectformat': ['sha1', 'sha256'],
};
function allowedEntry(line: string): boolean {
  const eq = line.indexOf('=');
  const key = eq < 0 ? line : line.slice(0, eq);
  const value = eq < 0 ? '' : line.slice(eq + 1);
  if (Object.hasOwn(PINNED, key)) return PINNED[key]!.includes(value);
  const core = /^core\.([^.]+)$/.exec(key);
  if (core) return CORE_KEYS.has(core[1]!);
  const remote = /^remote\..+\.(url|fetch|pushurl)$/.exec(key);
  if (!remote) return false;
  return remote[1] === 'fetch' || value.startsWith('https://github.com/') || path.isAbsolute(value);
}

describe("projectAdd: the checkout's own config (G76, G98)", { timeout: 60_000 }, () => {
  it('filter, textconv, merge driver, branch.* and pull.rebase in the checkout: the add succeeds, nothing runs, the clone holds only allowed keys and git() runs on it', async () => {
    const c = setup();
    commit(c.checkout, { '.gitattributes': 'a.txt filter=lfs diff=x merge=x\n' }, 'attributes');
    c.head = sh(c.checkout, ['rev-parse', 'HEAD']);
    sh(c.checkout, ['config', 'filter.lfs.clean', markerScript(path.join(c.root, 'lfs-clean.sh'), c.marker, 'filter-lfs-clean')]);
    sh(c.checkout, ['config', 'filter.lfs.smudge', markerScript(path.join(c.root, 'lfs-smudge.sh'), c.marker, 'filter-lfs-smudge')]);
    sh(c.checkout, ['config', 'diff.x.textconv', markerScript(path.join(c.root, 'textconv.sh'), c.marker, 'textconv')]);
    sh(c.checkout, ['config', 'merge.x.driver', `${markerScript(path.join(c.root, 'merge.sh'), c.marker, 'merge-driver')} %O %A %B`]);
    sh(c.checkout, ['config', 'branch.main.remote', 'origin']);
    sh(c.checkout, ['config', 'branch.main.merge', 'refs/heads/main']);
    sh(c.checkout, ['config', 'pull.rebase', 'true']);

    const r = await add(c);
    assert.equal(r.key, `local/${USER}/widget`);
    const local = sh(r.clone, ['config', '--list', '--local']).split('\n').filter(Boolean);
    const outside = local.filter((l) => !allowedEntry(l));
    assert.deepEqual(outside, [], `the clone's config holds keys G98 refuses: ${outside.join(', ')}`);
    const head = await git(gitEnv(c.p, { gitDir: r.clone }), ['rev-parse', 'HEAD']);
    assert.equal(head.code, 0);
    assert.equal(head.stdout.trim(), c.head, "the clone's HEAD is not the checkout's branch");
    assertOwnerUntouched(c);
  });

  it("a sha256 checkout: the clone is sha256, holds only allowed keys, and git() runs on it (owner's ruling 2026-10-20)", async () => {
    const c = setup({ objectFormat: 'sha256' });
    assert.equal(sh(c.checkout, ['rev-parse', '--show-object-format']), 'sha256', 'harness: the checkout is not sha256');
    const r = await add(c);
    assert.equal(sh(r.clone, ['rev-parse', '--show-object-format']), 'sha256');
    assert.equal(sh(r.clone, ['config', '--get', 'extensions.objectformat']), 'sha256');
    assert.equal(sh(r.clone, ['config', '--get', 'core.repositoryformatversion']), '1');
    const local = sh(r.clone, ['config', '--list', '--local']).split('\n').filter(Boolean);
    const outside = local.filter((l) => !allowedEntry(l));
    assert.deepEqual(outside, [], `the clone's config holds keys G98 refuses: ${outside.join(', ')}`);
    const head = await git(gitEnv(c.p, { gitDir: r.clone }), ['rev-parse', 'HEAD']);
    assert.equal(head.stdout.trim(), c.head);
    const next = commit(c.checkout, { 'c.txt': 'c\n' }, 'third');
    sh(c.checkout, ['push', '-q', 'fleet', 'main']);
    assert.equal(sh(r.clone, ['rev-parse', 'refs/heads/main']), next);
    assertOwnerUntouched(c);
  });
});

describe('projectAdd: keys', { timeout: 60_000 }, () => {
  for (const origin of [
    'https://github.com/Acme/widget.git',
    'https://github.com/Acme/widget',
    'git@github.com:Acme/widget.git',
    'ssh://git@github.com/Acme/widget.git',
  ]) {
    it(`origin ${origin} → GitHub/Acme/widget with a forge remote`, async () => {
      const c = setup({ origin });
      const r = await add(c);
      assert.equal(r.key, 'GitHub/Acme/widget');
      assert.equal(r.clone, cloneFor(c, 'GitHub/Acme/widget'));
      const proj = readProject(c, r.key);
      assert.ok(proj.forge_remote !== undefined && proj.forge_remote.includes('Acme/widget'), `forge_remote ${proj.forge_remote}`);
      assert.equal(proj.checkout, fs.realpathSync(c.checkout));
    });
  }

  it('a non-GitHub origin → local/<user>/<repo>', async () => {
    const c = setup({ origin: 'https://gitlab.example/other/widget.git' });
    assert.equal((await add(c)).key, `local/${USER}/widget`);
  });

  it('--source and --org override the origin', async () => {
    const c = setup({ origin: 'https://github.com/Acme/widget.git' });
    const r = await add(c, { source: 'local', org: 'someone' });
    assert.equal(r.key, 'local/someone/widget');
    assert.equal(r.clone, cloneFor(c, 'local/someone/widget'));
    readProject(c, r.key);
  });

  it('--source GitHub --org on a checkout with no origin', async () => {
    const c = setup();
    const r = await add(c, { source: 'GitHub', org: 'Acme' });
    assert.equal(r.key, 'GitHub/Acme/widget');
    readProject(c, r.key);
  });
});

describe('projectAdd: re-adding', { timeout: 60_000 }, () => {
  it('is idempotent and does not move the clone (pushed once)', async () => {
    const c = setup({ origin: 'https://github.com/Acme/widget.git' });
    const first = await add(c);
    const fileBytes = fs.readFileSync(projectFile(c, first.key), 'utf8');
    const refs = sh(first.clone, ['for-each-ref']);
    const second = await add(c);
    assert.deepEqual(second, first);
    assert.equal(fs.readFileSync(projectFile(c, first.key), 'utf8'), fileBytes);
    assert.equal(sh(first.clone, ['for-each-ref']), refs);
    assert.deepEqual(sh(c.checkout, ['config', '--get-all', 'remote.fleet.url']).split('\n'), [first.clone]);

    commit(c.checkout, { 'later.txt': 'later\n' }, 'later');
    await add(c);
    assert.equal(sh(first.clone, ['rev-parse', 'refs/heads/main']), c.head, 'a re-add moved the clone\'s branch');
  });

  it('an existing fleet remote with the same URL is fine', async () => {
    const c = setup();
    const key = `local/${USER}/widget`;
    sh(c.checkout, ['remote', 'add', 'fleet', cloneFor(c, key)]);
    const r = await add(c);
    assert.equal(r.key, key);
    assert.deepEqual(sh(c.checkout, ['config', '--get-all', 'remote.fleet.url']).split('\n'), [r.clone]);
    assert.equal(sh(r.clone, ['rev-parse', 'refs/heads/main']), c.head);
  });
});

describe('projectAdd: refusals write nothing', { timeout: 60_000 }, () => {
  it('an existing fleet remote with another URL', async () => {
    const c = setup();
    sh(c.checkout, ['remote', 'add', 'fleet', '/somewhere/else.git']);
    const before = configOf(c);
    await assert.rejects(add(c), /remote/i);
    assertNothingWritten(c, before);
  });

  it('a path that does not exist', async () => {
    const c = setup();
    const before = configOf(c);
    await assert.rejects(add(c, { checkout: path.join(c.root, 'src', 'nope') }), /exist|no such/i);
    assertNothingWritten(c, before);
  });

  it('a directory that is not a git checkout', async () => {
    const c = setup();
    const plain = path.join(c.root, 'plain');
    fs.mkdirSync(plain);
    const before = configOf(c);
    await assert.rejects(add(c, { checkout: plain }), /not a git/i);
    assertNothingWritten(c, before);
  });

  it('a bare repo given as the checkout', async () => {
    const c = setup();
    const bare = bareRepo(path.join(c.root, 'store.git')); // not named "bare": the message's keyword must come from the message
    sh(c.checkout, ['push', '-q', bare, 'main']);
    const before = configOf(c);
    await assert.rejects(add(c, { checkout: bare }), /bare/i);
    assertNothingWritten(c, before);
    assert.equal(gitTry(bare, ['config', '--get', 'remote.fleet.url']).status, 1, 'the bare repo got a fleet remote');
  });

  it('a checkout whose name fails the project-name rule', async () => {
    const c = setup({ name: 'my widget' });
    const before = configOf(c);
    await assert.rejects(add(c), /name/i);
    assertNothingWritten(c, before);
  });

  it('a detached HEAD in the checkout', async () => {
    const c = setup();
    sh(c.checkout, ['checkout', '-q', '--detach']);
    const before = configOf(c);
    await assert.rejects(add(c), /detached|branch/i);
    assertNothingWritten(c, before);
  });

  for (const [what, o, keyword] of [
    ['--source given alone', { source: 'local' }, /org/i],
    ['--org given alone', { org: 'Acme' }, /source/i],
    ['--source other than local|GitHub', { source: 'gitlab', org: 'Acme' }, /source|gitlab/i],
    ['an --org with a slash', { source: 'GitHub', org: 'bad/org' }, /org/i],
    ['an --org of ..', { source: 'local', org: '..' }, /org|\.\./i],
  ] as const) {
    it(what, async () => {
      const c = setup();
      const before = configOf(c);
      await assert.rejects(add(c, o), keyword);
      assertNothingWritten(c, before);
    });
  }

  it('an account with no accounts/<name>.json', async () => {
    const c = setup({ account: false });
    const before = configOf(c);
    await assert.rejects(add(c), /account/i);
    assertNothingWritten(c, before);
  });

  it('a non-repo already at <projects>/<key> is left as it was', async () => {
    const c = setup();
    const at = cloneFor(c, `local/${USER}/widget`);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, 'precious.txt'), 'keep me\n');
    const before = configOf(c);
    await assert.rejects(add(c), /exist|not a|empty/i);
    assert.deepEqual(fs.readdirSync(at), ['precious.txt']);
    assert.equal(fs.readFileSync(path.join(at, 'precious.txt'), 'utf8'), 'keep me\n');
    assert.deepEqual(filesUnder(path.join(c.configDir, 'projects')), []);
    assert.equal(configOf(c), before);
  });
});
