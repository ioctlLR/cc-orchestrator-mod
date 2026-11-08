// 2a rework: fleetd creates the project, as itself (G133 ruling, G134 gone; DESIGN §2b Projects and
// "Git through fleetd"; REMOTE-HELPER-2026-10-20 "Clone config"; STEP-2-PLAN §3 2a). Replaces the old
// test/git/project-add.test.ts: the owner's reads and the key are test/git/checkout.test.ts, the
// command line test/cli/project-add.test.ts, the transfers test/git/stream.test.ts.
//
// Seams (2a-rework-seams.md "Files", "project_add"):
//   src/git/project-create.ts:      projectCreate(req, { paths, configDir, config }) →
//                                   Promise<{ key, remote: 'fleet::<key>', branch_exists: boolean }>
//     req = { source: 'local'|'GitHub', org, repo, account, checkout, object_format: 'sha1'|'sha256',
//             branch, forge_remote? }
//   src/socket/handlers/project-add.ts: projectAddCall(deps) → CallSpec (acting, `envelope: false`),
//                                   deps the same `{ paths, configDir, config }`.
// Choices where the seams name no shape (stated in the report): `config` is a function returning
// the current FleetConfig (as HandlerDeps.config is); the export is `projectAddCall`; projectCreate
// refuses by throwing a CallError (src/socket/protocol.ts) with the seams' code, so the handler can
// pass it on (`bad_request` for a bad field or an unknown account, `conflict` for an existing
// project or clone that does not match), and refusals write nothing.
//
// Rules pinned here that the docs leave implicit:
//   - the clone `<projects>/<key>` is bare, HEAD names `refs/heads/<branch>`, its object format is
//     the request's, `receive.denynonfastforwards` reads `true`, there is no `core.sharedrepository`
//     and no setgid dir, and its `config --list --local` holds only what G98 allows (as in
//     run.test.ts: core.sharedrepository refused), so fleetd's `git()` runs on it. It has no hooks
//     dir at all (`--template=`), whatever the process HOME's `init.templateDir` or GIT_TEMPLATE_DIR say.
//   - modes, whatever the umask: each dir projectCreate creates on the way (`<projects>`,
//     `<projects>/<source>`, `<projects>/<source>/<org>`) and the clone dir are 0700; the dirs inside
//     the clone are git's and not pinned (the clone's 0700 closes them). The project file is 0640,
//     each dir created for it 0750, written atomically (no temp file left beside it); it passes the
//     strict ProjectSchema with exactly `account`, `checkout` and, when given, `forge_remote`, and the
//     real loader then lists the project.
//   - `branch_exists` is whether the clone holds `refs/heads/<branch>`: false for a new clone, true
//     once the branch is there; a re-create with the same checkout and account is idempotent (the
//     same answer, the project file byte-identical, the clone's refs and config untouched).
//   - a branch is refused wherever `git check-ref-format --branch` refuses it (each row is first
//     checked against git itself).
//
// Left open: what a conflict's message says beyond the value it names; whether `<projects>` itself
// is created when it already exists with another mode (kept as it is here).
//
// Until src/git/project-create.ts and src/socket/handlers/project-add.ts exist this file fails to import.

import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { projectCreate } from '../../src/git/project-create.ts';
import { projectAddCall } from '../../src/socket/handlers/project-add.ts';
import { git } from '../../src/git/run.ts';
import { gitEnv, ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { ProjectSchema } from '../../src/config/schemas.ts';
import { ACTING_CALLS, type PeerCred } from '../../src/socket/protocol.ts';
import { SocketServer } from '../../src/socket/server.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import { realClock } from '../../src/util/clock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore } from '../helpers/store.ts';
import { FLEET_UID, PEERS, call, loadHarnessConfig, staticSource } from '../helpers/socket-client.ts';
import { scaf, sh, gitTry, bareRepo, plantHook, markerScript, markerLines } from '../helpers/git-repo.ts';

// ---- a hostile process HOME and template dir for the whole file ----

const HOME_ROOT = tmpDir('fleetd-pcreate-home-');
const HOME = path.join(HOME_ROOT, 'home');
const HOME_MARKER = path.join(HOME_ROOT, 'HOME-MARKER');
const TEMPLATE = path.join(HOME_ROOT, 'template');
const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'GIT_TEMPLATE_DIR'] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

before(() => {
  for (const h of ['pre-receive', 'update', 'post-receive', 'post-update', 'reference-transaction']) plantHook(path.join(TEMPLATE, 'hooks'), h, HOME_MARKER);
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(path.join(HOME, '.gitconfig'), `[init]\n\ttemplateDir = ${TEMPLATE}\n[core]\n\tsharedRepository = group\n`);
  process.env.HOME = HOME;
  process.env.XDG_CONFIG_HOME = path.join(HOME, '.config');
  process.env.GIT_TEMPLATE_DIR = TEMPLATE;
  // Harness check: plain git under this HOME copies the template's hooks into a new bare repo.
  const probe = path.join(HOME_ROOT, 'probe.git');
  gitTry(HOME_ROOT, ['init', '-q', '--bare', probe], { HOME, GIT_CONFIG_GLOBAL: undefined as unknown as string });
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

interface Ctx { root: string; p: Paths; configDir: string; cfg: FleetConfig; checkout: string }

async function setup(): Promise<Ctx> {
  const root = tmpDir();
  const cfg = loadHarnessConfig(root); // accounts owner (engineer) and second; config at <root>/config
  const configDir = path.join(root, 'config');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const p = paths({ stateDir: state, configDir, socket: path.join(root, 'run', 'fleetd.sock'), projects: path.join(state, 'projects') });
  await ensureGitconfig(p);
  return { root, p, configDir, cfg, checkout: path.join(root, 'work', 'widget') };
}

type Req = Parameters<typeof projectCreate>[0];

const reqOf = (c: Ctx, over: Record<string, unknown> = {}): Req =>
  ({ source: 'local', org: 'o', repo: 'widget', account: 'owner', checkout: c.checkout, object_format: 'sha1', branch: 'main', ...over }) as Req;

const create = (c: Ctx, over: Record<string, unknown> = {}) =>
  projectCreate(reqOf(c, over), { paths: c.p, configDir: c.configDir, config: () => c.cfg });

const cloneOf = (c: Ctx, key = 'local/o/widget') => path.join(c.p.projects, ...key.split('/'));
const fileOf = (c: Ctx, key = 'local/o/widget') => path.join(c.configDir, 'projects', `${key}.json`);
const mode = (p: string) => fs.statSync(p).mode & 0o7777;

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.lstatSync(path.join(dir, f)).isFile()).sort();
}

/** G98's allowlist for a clone's own config, as run.test.ts pins it (decision 4: no core.sharedrepository). */
function allowedEntry(line: string): boolean {
  const eq = line.indexOf('=');
  const key = eq < 0 ? line : line.slice(0, eq);
  const value = eq < 0 ? '' : line.slice(eq + 1);
  const pinned: Record<string, readonly string[]> = {
    'receive.denynonfastforwards': ['true'], 'core.repositoryformatversion': ['0', '1'], 'extensions.objectformat': ['sha1', 'sha256'],
  };
  if (Object.hasOwn(pinned, key)) return pinned[key]!.includes(value);
  const core = /^core\.([^.]+)$/.exec(key);
  if (core) return ['filemode', 'bare', 'logallrefupdates', 'ignorecase', 'symlinks', 'precomposeunicode'].includes(core[1]!);
  return false;
}

async function assertFleetClone(c: Ctx, clone: string, format: 'sha1' | 'sha256', branch: string): Promise<void> {
  assert.equal(sh(clone, ['rev-parse', '--is-bare-repository']), 'true');
  assert.equal(sh(clone, ['symbolic-ref', 'HEAD']), `refs/heads/${branch}`);
  assert.equal(sh(clone, ['rev-parse', '--show-object-format']), format);
  assert.equal(sh(clone, ['config', '--get', 'receive.denyNonFastforwards']), 'true', 'receive.denyNonFastforwards is not true');
  assert.equal(gitTry(clone, ['config', '--get', 'core.sharedRepository']).status, 1, 'the clone is group-shared');
  const local = sh(clone, ['config', '--list', '--local']).split('\n').filter(Boolean);
  assert.deepEqual(local.filter((l) => !allowedEntry(l)), [], `the clone's config holds keys G98 refuses: ${local.join(', ')}`);
  // `--template=`: no hooks dir at all (git's own template would add hooks/*.sample).
  assert.equal(fs.existsSync(path.join(clone, 'hooks')), false, `the clone has a hooks dir: ${fs.existsSync(path.join(clone, 'hooks')) ? fs.readdirSync(path.join(clone, 'hooks')).join(', ') : ''}`);
  for (const d of [clone, ...(fs.readdirSync(clone, { recursive: true }) as string[]).map((f) => path.join(clone, f))]) {
    if (fs.lstatSync(d).isDirectory()) assert.equal(mode(d) & 0o2000, 0, `${d} is setgid`);
  }
  const r = await git(gitEnv(c.p, { gitDir: clone }), ['rev-parse', '--is-bare-repository']);
  assert.equal(r.stdout.trim(), 'true', "fleetd's git() does not run on the clone");
  assert.deepEqual(markerLines(HOME_MARKER), [], `a template hook or the process HOME ran: ${markerLines(HOME_MARKER).join(', ')}`);
}

/** Puts `branch` into the clone the way a helper push would leave it (plain git, the test's own uid). */
function seedBranch(c: Ctx, clone: string, branch = 'main', format?: 'sha256'): string {
  const src = scaf(path.join(c.root, `seed-${branch.replaceAll('/', '-')}`), { branch, objectFormat: format });
  sh(clone, ['fetch', '-q', src.dir, `refs/heads/${branch}:refs/heads/${branch}`]);
  return src.head;
}

describe('projectCreate: the clone', { timeout: 60_000 }, () => {
  const umask0 = process.umask();
  afterEach(() => { process.umask(umask0); });

  for (const umask of [0o002, 0o077]) {
    it(`a new sha1 project (umask ${umask.toString(8).padStart(3, '0')}): bare, 0700 on the way down, no hooks, G98-clean`, async () => {
      const c = await setup();
      process.umask(umask);
      const r = await create(c);
      process.umask(umask0);
      assert.deepEqual(r, { key: 'local/o/widget', remote: 'fleet::local/o/widget', branch_exists: false });
      const clone = cloneOf(c);
      for (const d of [c.p.projects, path.join(c.p.projects, 'local'), path.join(c.p.projects, 'local', 'o'), clone])
        assert.equal(mode(d), 0o700, `${d} is ${mode(d).toString(8)}, want 700`);
      await assertFleetClone(c, clone, 'sha1', 'main');
    });
  }

  it('sha256 with another initial branch (one with a slash)', async () => {
    const c = await setup();
    const r = await create(c, { source: 'GitHub', org: 'Acme', object_format: 'sha256', branch: 'release/1.x' });
    assert.deepEqual(r, { key: 'GitHub/Acme/widget', remote: 'fleet::GitHub/Acme/widget', branch_exists: false });
    const clone = cloneOf(c, 'GitHub/Acme/widget');
    await assertFleetClone(c, clone, 'sha256', 'release/1.x');
    assert.equal(sh(clone, ['config', '--get', 'extensions.objectformat']), 'sha256');
    assert.equal(sh(clone, ['config', '--get', 'core.repositoryformatversion']), '1');
  });
});

describe('projectCreate: the project file', { timeout: 60_000 }, () => {
  const umask0 = process.umask();
  afterEach(() => { process.umask(umask0); });

  it('strict ProjectSchema, account and checkout only, 0640 in 0750 dirs whatever the umask (077 here), atomic; the loader lists it', async () => {
    const c = await setup();
    process.umask(0o077);
    await create(c);
    process.umask(umask0);
    const f = fileOf(c);
    const v = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.ok(ProjectSchema.safeParse(v).success, `the project file fails ProjectSchema: ${JSON.stringify(v)}`);
    assert.deepEqual(v, { account: 'owner', checkout: c.checkout });
    assert.equal(mode(f), 0o640);
    assert.equal(mode(path.dirname(f)), 0o750, 'the dir created for the project file');
    assert.deepEqual(fs.readdirSync(path.dirname(f)), ['widget.json'], 'a temp file was left beside the project file');
    const reloaded = loadHarnessConfig(c.root);
    assert.equal(reloaded.projects.get('local/o/widget' as never)?.account, 'owner', 'the loader does not list the project');
    assert.deepEqual(reloaded.errors.filter((e) => JSON.stringify(e).includes('widget')), []);
  });

  it('with a forge remote: GitHub/<org>/<repo>.json names it; each dir created is 0750', async () => {
    const c = await setup();
    process.umask(0o077);
    await create(c, { source: 'GitHub', org: 'Acme', forge_remote: 'https://github.com/Acme/widget.git' });
    process.umask(umask0);
    const f = fileOf(c, 'GitHub/Acme/widget');
    const v = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.ok(ProjectSchema.safeParse(v).success);
    assert.deepEqual(v, { account: 'owner', checkout: c.checkout, forge_remote: 'https://github.com/Acme/widget.git' });
    for (const d of [path.join(c.configDir, 'projects', 'GitHub'), path.dirname(f)]) assert.equal(mode(d), 0o750, d);
  });
});

describe('projectCreate: again, and branch_exists', { timeout: 60_000 }, () => {
  it('is idempotent: the same answer, the file byte-identical, the clone untouched', async () => {
    const c = await setup();
    const first = await create(c);
    const bytes = fs.readFileSync(fileOf(c), 'utf8');
    const cfgBytes = fs.readFileSync(path.join(cloneOf(c), 'config'), 'utf8');
    assert.deepEqual(await create(c), first);
    assert.equal(fs.readFileSync(fileOf(c), 'utf8'), bytes);
    assert.equal(fs.readFileSync(path.join(cloneOf(c), 'config'), 'utf8'), cfgBytes);
  });

  it('branch_exists is true once the clone holds the branch, and a re-create moves nothing', async () => {
    const c = await setup();
    await create(c);
    const head = seedBranch(c, cloneOf(c));
    const refs = sh(cloneOf(c), ['for-each-ref']);
    assert.equal((await create(c)).branch_exists, true);
    assert.equal(sh(cloneOf(c), ['for-each-ref']), refs);
    assert.equal(sh(cloneOf(c), ['rev-parse', 'refs/heads/main']), head);
    // Another branch of the same project: the clone lacks it.
    assert.equal((await create(c, { branch: 'trunk' })).branch_exists, false);
  });

  it('an existing fleet clone (no project file yet) is kept', async () => {
    const c = await setup();
    await create(c);
    const head = seedBranch(c, cloneOf(c));
    fs.rmSync(fileOf(c));
    const r = await create(c);
    assert.equal(r.branch_exists, true);
    assert.equal(sh(cloneOf(c), ['rev-parse', 'refs/heads/main']), head);
    assert.ok(fs.existsSync(fileOf(c)));
  });
});

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Rejects with a CallError of `code` whose message matches `keyword`. */
async function refusedWith(p: Promise<unknown>, code: 'bad_request' | 'conflict', keyword: RegExp): Promise<void> {
  await assert.rejects(p, (err: Error & { code?: string }) => {
    assert.equal(err.code, code, `want ${code}, got ${err.code}: ${err.message}`);
    assert.match(err.message, keyword);
    return true;
  });
}

const STARTER = { target: 'main', unit_test: 'npm test', ecosystems: ['npm'], inputs: [], build_scripts: [], network_exceptions: [], land: 'build', build: 'npm run build', approval: 'report' };
const mergeOf = (c: Ctx) => path.join(c.configDir, 'projects', 'local', 'o', 'widget.merge.json');

describe('projectCreate: the starter merge.json (owner, 2026-11-06)', { timeout: 60_000 }, () => {
  it('written beside the project file, 0640, and the loader takes it; the answer says written', async () => {
    const c = await setup();
    const r = await create(c, { merge: STARTER });
    assert.equal(r.merge, 'written');
    assert.deepEqual(JSON.parse(fs.readFileSync(mergeOf(c), 'utf8')), STARTER);
    assert.equal(mode(mergeOf(c)), 0o640);
    const reloaded = loadHarnessConfig(c.root);
    assert.equal(reloaded.projects.get('local/o/widget' as never)?.merge?.land, 'build');
    assert.deepEqual(reloaded.errors.filter((e) => JSON.stringify(e).includes('widget')), []);
  });

  it('an existing merge.json is kept byte for byte, whatever it holds; the answer says kept', async () => {
    const c = await setup();
    await create(c);
    fs.writeFileSync(mergeOf(c), 'hand-made\n');
    const r = await create(c, { merge: STARTER });
    assert.equal(r.merge, 'kept');
    assert.equal(fs.readFileSync(mergeOf(c), 'utf8'), 'hand-made\n');
  });

  it('no starter in the request: no merge.json, no merge key in the answer', async () => {
    const c = await setup();
    const r = await create(c);
    assert.equal('merge' in r, false);
    assert.equal(fs.existsSync(mergeOf(c)), false);
  });
});

describe('projectCreate: conflicts (409) leave what is there', { timeout: 60_000 }, () => {
  it('the project exists for another checkout, or another account', async () => {
    const c = await setup();
    await create(c);
    const bytes = fs.readFileSync(fileOf(c), 'utf8');
    await refusedWith(create(c, { checkout: '/elsewhere/widget' }), 'conflict', new RegExp(escapeRe(c.checkout)));
    await refusedWith(create(c, { account: 'second' }), 'conflict', /owner/);
    assert.equal(fs.readFileSync(fileOf(c), 'utf8'), bytes);
  });

  it('a project file that is not JSON', async () => {
    const c = await setup();
    fs.mkdirSync(path.dirname(fileOf(c)), { recursive: true });
    fs.writeFileSync(fileOf(c), '{ not json');
    await refusedWith(create(c), 'conflict', /json|project/i);
    assert.equal(fs.readFileSync(fileOf(c), 'utf8'), '{ not json');
    assert.equal(fs.existsSync(cloneOf(c)), false);
  });

  for (const [what, plant, keyword] of [
    ['a non-repo dir', (at: string) => { fs.mkdirSync(at, { recursive: true }); fs.writeFileSync(path.join(at, 'precious.txt'), 'keep me\n'); }, /exist|not a|repo/i],
    ['a file', (at: string) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, 'keep me\n'); }, /exist|not a/i],
    ['a non-bare repo', (at: string) => { scaf(at); }, /bare/i],
  ] as const) {
    it(`${what} at the clone path: left as it was, no project file`, async () => {
      const c = await setup();
      plant(cloneOf(c));
      const before = fs.lstatSync(cloneOf(c)).isDirectory() ? filesUnder(cloneOf(c)) : [fs.readFileSync(cloneOf(c), 'utf8')];
      await refusedWith(create(c), 'conflict', keyword);
      assert.deepEqual(fs.lstatSync(cloneOf(c)).isDirectory() ? filesUnder(cloneOf(c)) : [fs.readFileSync(cloneOf(c), 'utf8')], before);
      assert.equal(fs.existsSync(fileOf(c)), false, 'a project file was written');
    });
  }

  it('an existing clone of another object format', async () => {
    const c = await setup();
    await create(c);
    fs.rmSync(fileOf(c));
    await refusedWith(create(c, { object_format: 'sha256' }), 'conflict', /sha1|sha256|format/i);
    assert.equal(sh(cloneOf(c), ['rev-parse', '--show-object-format']), 'sha1');
    assert.equal(fs.existsSync(fileOf(c)), false);
  });

  it("an existing clone holding a key G98 refuses (checked through fleetd's git())", async () => {
    const c = await setup();
    const clone = cloneOf(c);
    fs.mkdirSync(path.dirname(clone), { recursive: true });
    bareRepo(clone);
    const marker = path.join(c.root, 'MARKER');
    sh(clone, ['config', 'core.fsmonitor', markerScript(path.join(c.root, 'fsm.sh'), marker, 'fsmonitor')]);
    await refusedWith(create(c), 'conflict', /core\.fsmonitor/i);
    assert.equal(sh(clone, ['config', '--get', 'core.fsmonitor']), path.join(c.root, 'fsm.sh'), 'the clone was changed');
    assert.equal(fs.existsSync(fileOf(c)), false);
    assert.deepEqual(markerLines(marker), []);
  });
});

// Impl review 1 regressions: a `.git` in an existing clone, a symlinked level under <projects>, and
// two concurrent calls for one key.
describe('projectCreate: impl review 1', { timeout: 60_000 }, () => {
  for (const [what, plant] of [
    ['a .git dir', (clone: string) => bareRepo(path.join(clone, '.git'))],
    ['a .git gitfile', (clone: string) => fs.writeFileSync(path.join(clone, '.git'), `gitdir: ${clone}\n`)],
  ] as const) {
    it(`an existing clone holding ${what}: 409, left as it was`, async () => {
      const c = await setup();
      await create(c);
      fs.rmSync(fileOf(c));
      plant(cloneOf(c));
      const before = filesUnder(cloneOf(c));
      await refusedWith(create(c), 'conflict', /\.git/);
      assert.deepEqual(filesUnder(cloneOf(c)), before);
      assert.equal(fs.existsSync(fileOf(c)), false);
    });
  }

  it('a symlinked org dir under <projects>: 409, nothing written through it', async () => {
    const c = await setup();
    await create(c);
    const target = path.dirname(cloneOf(c));
    fs.symlinkSync(target, path.join(path.dirname(target), 'o2'));
    const before = fs.readdirSync(target);
    await refusedWith(create(c, { org: 'o2', repo: 'other' }), 'conflict', /o2/);
    assert.deepEqual(fs.readdirSync(target), before, 'a clone was created through the symlink');
    assert.equal(fs.existsSync(fileOf(c, 'local/o2/other')), false);
  });

  it('two concurrent calls for one key: both answer the same, one clone', async () => {
    const c = await setup();
    const [a, b] = await Promise.all([create(c), create(c)]);
    assert.deepEqual(a, b);
    await assertFleetClone(c, cloneOf(c), 'sha1', 'main');
  });
});

describe('projectCreate: bad fields (400) write nothing', { timeout: 60_000 }, () => {
  const BAD_BRANCHES = ['', 'a..b', 'a:b', 'a*b', 'a?b', 'a[b', 'a\\b', 'a^b', 'a~b', 'a b', 'a\tb', '-a', 'a.lock', 'a@{b', 'a/', '/a', 'a//b', 'a/.b'];
  const ROWS: [string, Record<string, unknown>, RegExp][] = [
    ['source gitlab', { source: 'gitlab' }, /source|gitlab/i],
    ['an org with a slash', { org: 'bad/org' }, /org|name/i],
    ['an org of ..', { org: '..' }, /org|name|\.\./i],
    ['an org starting with .', { org: '.hidden' }, /org|name/i],
    ['an org starting with -', { org: '-x' }, /org|name/i],
    ['an empty org', { org: '' }, /org|name/i],
    ['a repo ending in .merge', { repo: 'widget.merge' }, /merge|repo|name/i],
    ['a repo with a space', { repo: 'my widget' }, /repo|name/i],
    ['an account that is not configured', { account: 'nobody' }, /nobody/],
    ['an account with a slash', { account: '../owner' }, /account|owner/i],
    ['a relative checkout', { checkout: 'work/widget' }, /checkout|absolute/i],
    ['object_format sha512', { object_format: 'sha512' }, /format|sha512/i],
    ['a forge_remote off GitHub', { forge_remote: 'https://gitlab.com/Acme/widget.git' }, /forge|github/i],
    ['a forge_remote over plain http', { forge_remote: 'http://github.com/Acme/widget.git' }, /forge|github|https/i],
    ['a forge_remote in scp form', { forge_remote: 'git@github.com:Acme/widget.git' }, /forge|github|https/i],
    ['a starter merge.json that fails MergeSchema', { merge: { target: 'main' } }, /merge\.json/],
    ...BAD_BRANCHES.map((b): [string, Record<string, unknown>, RegExp] => [`branch ${JSON.stringify(b)}`, { branch: b }, /branch/i]),
  ];

  it('harness: git itself refuses every branch row', () => {
    for (const b of BAD_BRANCHES) assert.notEqual(gitTry('/', ['check-ref-format', '--branch', b]).status, 0, `git accepts ${JSON.stringify(b)}`);
  });

  for (const [what, over, keyword] of ROWS) {
    it(what, async () => {
      const c = await setup();
      const configFiles = filesUnder(path.join(c.configDir, 'projects'));
      await refusedWith(create(c, over), 'bad_request', keyword);
      assert.deepEqual(filesUnder(path.join(c.configDir, 'projects')), configFiles, 'a project file was written');
      assert.deepEqual(fs.existsSync(c.p.projects) ? fs.readdirSync(c.p.projects, { recursive: true }) : [], [], 'something was created under <projects>');
    });
  }
});

describe('the project_add call (acting, no envelope; git rights)', { timeout: 60_000 }, () => {
  async function server(c: Ctx) {
    const store = memoryStore(realClock);
    let peer: PeerCred = PEERS.owner;
    const s = new SocketServer({
      store, config: staticSource(c.cfg), clock: realClock, peerCred: () => peer, fleetUid: FLEET_UID, dev: false,
      calls: [projectAddCall({ paths: c.p, configDir: c.configDir, config: () => c.cfg })],
    });
    const sock = path.join(c.root, 'run', 'fleetd.sock');
    await s.listen(sock);
    after(async () => { await s.close(); store.close(); });
    return { as: (p: PeerCred, body: unknown) => { peer = p; return call(sock, 'project_add', body); } };
  }

  it('project_add is an acting call', () => {
    assert.ok((ACTING_CALLS as readonly string[]).includes('project_add'));
  });

  it('the owner (an engineer), with no attachment: 200 with the answer', async () => {
    const c = await setup();
    const s = await server(c);
    const r = await s.as(PEERS.owner, reqOf(c));
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { ok: true, data: { key: 'local/o/widget', remote: 'fleet::local/o/widget', branch_exists: false } });
    assert.ok(fs.existsSync(cloneOf(c)) && fs.existsSync(fileOf(c)));
    // Git rights gate the caller, not the project's account: the owner onboards the second person's projects.
    const her = await s.as(PEERS.owner, reqOf(c, { org: 'sam', account: 'second' }));
    assert.equal(her.status, 200, her.text);
    assert.equal(JSON.parse(fs.readFileSync(fileOf(c, 'local/sam/widget'), 'utf8')).account, 'second');
  });

  for (const [what, peer, reason] of [
    ["fleetd's own uid", PEERS.fleet, 'fleet-uid'],
    ['a uid that is no account', PEERS.other, 'not-an-account'],
    ['an account without git rights (not engineer)', PEERS.second, undefined],
  ] as const) {
    it(`${what}: 403 forbidden_peer${reason ? ` (${reason})` : ', no reason, saying git rights'}, nothing written`, async () => {
      const c = await setup();
      const s = await server(c);
      const r = await s.as(peer, reqOf(c));
      assert.equal(r.status, 403, r.text);
      assert.equal(r.json?.error?.code, 'forbidden_peer');
      assert.equal(r.json?.error?.reason, reason);
      if (reason === undefined) assert.match(r.json.error.message, /git rights/i);
      assert.equal(fs.existsSync(cloneOf(c)), false);
      assert.equal(fs.existsSync(fileOf(c)), false);
    });
  }

  for (const [what, body, status, code] of [
    ['an extra key (strict body)', { extra: 1 }, 400, 'bad_request'],
    ['an unknown account', { account: 'nobody' }, 400, 'bad_request'],
  ] as const) {
    it(`${what}: ${status} ${code}`, async () => {
      const c = await setup();
      const s = await server(c);
      const r = await s.as(PEERS.owner, { ...reqOf(c), ...body });
      assert.equal(r.status, status, r.text);
      assert.equal(r.json?.error?.code, code);
      assert.equal(fs.existsSync(cloneOf(c)), false);
    });
  }

  it('a conflict is 409 conflict', async () => {
    const c = await setup();
    const s = await server(c);
    assert.equal((await s.as(PEERS.owner, reqOf(c))).status, 200);
    const r = await s.as(PEERS.owner, { ...reqOf(c), checkout: '/elsewhere/widget' });
    assert.equal(r.status, 409, r.text);
    assert.equal(r.json?.error?.code, 'conflict');
  });
});
