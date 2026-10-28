// 2a rework: the owner side's reads of its own checkout, and the project key (G133 ruling, DESIGN §2b
// "Git through fleetd"; STEP-2-PLAN §3 2a; G33, G76). Moved from the old test/git/project-add.test.ts:
// the key cases and the checkout refusals. What fleetd writes is test/git/project-create.test.ts; the
// command line is test/cli/project-add.test.ts.
//
// Seams (2a-rework-seams.md "Files", src/git/checkout.ts, run by the owner):
//   readCheckout(given: string): Promise<Checkout>   Checkout ⊇ { top, branch, format: 'sha1'|'sha256',
//                                                     origin?: string }
//   projectKeyFor(flags: { source?: string; org?: string }, co: Checkout) → { source, org, repo,
//                                                     forgeRemote?: string }   (sync or async)
//   githubRepo(url: string) → { org, repo } | undefined
// The seams name the functions but not their shapes; these are the shapes of the pre-rework
// project-add.ts they move from (its `Checkout` and `Key`). A refusal rejects (or throws) an Error
// whose message names the problem; each test matches one keyword, case-insensitively.
//
// Rules pinned here that the docs leave implicit:
//   - `top` is the realpath of the checkout's top (G33): a symlinked path is resolved, and the repo
//     part of a local key is the realpath's basename. A path inside a checkout is refused or read as
//     the top (both accepted). A detached HEAD is refused (no branch to push).
//   - the key: `--source`/`--org` when both are given (either alone is refused; `--source` is `local`
//     or `GitHub`); else a github.com origin (https, ssh:// or scp form, `.git` optional) gives
//     `GitHub/<org>/<repo>` and a `forgeRemote` that is an `https://github.com/` URL naming
//     `<org>/<repo>` (project_add accepts only that form); else `local/<os user>/<basename>`. Every
//     part matches the loader's name rule (letters, digits, `.`, `_`, `-`, not starting with `.` or
//     `-`) and the repo does not end in `.merge`.
//   - githubRepo matches github.com itself only: a look-alike host or a path naming github.com is
//     not GitHub.
//   - reading runs nothing and writes nothing: whatever the checkout's hooks and config (G76
//     filters, textconv, merge driver, core.fsmonitor, hooks) or the owner's global config hold, or
//     fleetd's own process env says (GIT_DIR, GIT_CONFIG_COUNT), no marker is written, the read is of
//     the given checkout, and its `.git/config` and the owner's global files are byte-identical.
//
// Left open: the repo part when a non-GitHub origin's basename differs from the checkout's (these
// tests keep them equal); what readCheckout returns about an existing `fleet` remote (the CLI's
// refusal of one with another URL is pinned in test/cli/project-add.test.ts).
//
// Until src/git/checkout.ts exists this file fails to import.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCheckout, projectKeyFor, githubRepo } from '../../src/git/checkout.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { scaf, sh, gitTry, commit, bareRepo, plantHook, markerScript, markerLines } from '../helpers/git-repo.ts';

const USER = os.userInfo().username;

// ---- a hostile owner HOME for the whole file ----

const HOME_ROOT = tmpDir('fleetd-checkout-home-');
const HOME = path.join(HOME_ROOT, 'home');
const XDG = path.join(HOME, '.config');
const HOME_MARKER = path.join(HOME_ROOT, 'HOME-MARKER');
const GLOBAL_FILES = [path.join(HOME, '.gitconfig'), path.join(XDG, 'git', 'config')];
const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
let globalBytes: string[] = [];

before(() => {
  fs.mkdirSync(path.join(XDG, 'git'), { recursive: true });
  const hooks = path.join(HOME, 'hooks');
  for (const h of ['pre-push', 'reference-transaction', 'post-index-change', 'post-checkout']) plantHook(hooks, h, HOME_MARKER);
  const fsm = markerScript(path.join(HOME, 'fsm.sh'), HOME_MARKER, 'global-fsmonitor');
  const body = ['[user]', '\tname = Owner Person', '\temail = owner@home.invalid', '[core]', `\thooksPath = ${hooks}`, `\tfsmonitor = ${fsm}`, ''].join('\n');
  for (const f of GLOBAL_FILES) fs.writeFileSync(f, body);
  globalBytes = GLOBAL_FILES.map((f) => fs.readFileSync(f, 'utf8'));
  process.env.HOME = HOME;
  process.env.XDG_CONFIG_HOME = XDG;
  // Harness check: plain git that reads this global config fires its hooks.
  const probe = path.join(HOME_ROOT, 'probe');
  fs.mkdirSync(probe);
  gitTry(probe, ['init', '-q'], { HOME, XDG_CONFIG_HOME: XDG, GIT_CONFIG_GLOBAL: undefined as unknown as string });
  gitTry(probe, ['commit', '-q', '--allow-empty', '-m', 'p'], { HOME, XDG_CONFIG_HOME: XDG, GIT_CONFIG_GLOBAL: undefined as unknown as string });
  assert.ok(markerLines(HOME_MARKER).includes('reference-transaction'), 'harness: the hostile global hooksPath does not fire under plain git');
  fs.rmSync(HOME_MARKER);
});

after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ---- per-test setup ----

interface Ctx { root: string; checkout: string; head: string; marker: string }

function setup(o: { name?: string; origin?: string; objectFormat?: 'sha256' } = {}): Ctx {
  const root = tmpDir();
  const r = scaf(path.join(root, 'src', o.name ?? 'widget'), { files: { 'a.txt': 'a\n' }, origin: o.origin, objectFormat: o.objectFormat });
  sh(r.dir, ['branch', 'feature']);
  commit(r.dir, { 'b.txt': 'b\n' }, 'second on main');
  return { root, checkout: r.dir, head: sh(r.dir, ['rev-parse', 'HEAD']), marker: path.join(root, 'MARKER') };
}

async function keyOf(c: Ctx, flags: { source?: string; org?: string } = {}, given = c.checkout) {
  const co = await readCheckout(given);
  const k = await projectKeyFor(flags, co);
  return { co, k, key: `${k.source}/${k.org}/${k.repo}` };
}

const configOf = (c: Ctx) => fs.readFileSync(path.join(c.checkout, '.git', 'config'), 'utf8');

function assertNothingRan(c: Ctx): void {
  assert.deepEqual(markerLines(HOME_MARKER), [], `the owner's global config ran: ${markerLines(HOME_MARKER).join(', ')}`);
  assert.deepEqual(markerLines(c.marker), [], `the checkout's hooks or config ran: ${markerLines(c.marker).join(', ')}`);
  assert.deepEqual(GLOBAL_FILES.map((f) => fs.readFileSync(f, 'utf8')), globalBytes, "the owner's global git config changed");
}

describe('readCheckout and projectKeyFor: a checkout with no origin', { timeout: 60_000 }, () => {
  it('local/<user>/<repo>, no forge remote; top, branch and format read', async () => {
    const c = setup();
    const { co, k, key } = await keyOf(c);
    assert.equal(key, `local/${USER}/widget`);
    assert.equal(k.forgeRemote, undefined, 'a checkout with no origin has no forge remote');
    assert.equal(co.top, fs.realpathSync(c.checkout));
    assert.equal(co.branch, 'main');
    assert.equal(co.format, 'sha1');
    assert.equal(co.origin, undefined);
    assertNothingRan(c);
  });

  it('the current branch is the one read, whatever its name', async () => {
    const c = setup();
    sh(c.checkout, ['checkout', '-q', 'feature']);
    assert.equal((await readCheckout(c.checkout)).branch, 'feature');
  });

  it('a sha256 checkout is read as sha256', async () => {
    const c = setup({ objectFormat: 'sha256' });
    assert.equal(sh(c.checkout, ['rev-parse', '--show-object-format']), 'sha256', 'harness: the checkout is not sha256');
    assert.equal((await readCheckout(c.checkout)).format, 'sha256');
  });

  it('a symlinked path reads the realpath; the repo name comes from it (G33)', async () => {
    const c = setup();
    const links = path.join(c.root, 'links');
    fs.mkdirSync(links);
    fs.symlinkSync(c.checkout, path.join(links, 'w'));
    const { co, key } = await keyOf(c, {}, path.join(links, 'w'));
    assert.equal(co.top, fs.realpathSync(c.checkout));
    assert.equal(key, `local/${USER}/widget`);
  });

  it('a path inside a checkout is refused, or read as the top (G33)', async () => {
    const c = setup();
    const sub = path.join(c.checkout, 'sub');
    fs.mkdirSync(sub);
    let co;
    try {
      co = await readCheckout(sub);
    } catch (err) {
      assert.match((err as Error).message, /top|inside|root/i);
      return;
    }
    assert.equal(co.top, fs.realpathSync(c.checkout));
  });
});

describe('projectKeyFor: keys', { timeout: 60_000 }, () => {
  for (const origin of [
    'https://github.com/Acme/widget.git',
    'https://github.com/Acme/widget',
    'git@github.com:Acme/widget.git',
    'ssh://git@github.com/Acme/widget.git',
  ]) {
    it(`origin ${origin} → GitHub/Acme/widget with an https://github.com/ forge remote`, async () => {
      const c = setup({ origin });
      const { co, k, key } = await keyOf(c);
      assert.equal(co.origin, origin);
      assert.equal(key, 'GitHub/Acme/widget');
      assert.ok(k.forgeRemote?.startsWith('https://github.com/') && k.forgeRemote.includes('Acme/widget'), `forgeRemote ${k.forgeRemote}`);
    });
  }

  it('a non-GitHub origin → local/<user>/<repo>, no forge remote', async () => {
    const c = setup({ origin: 'https://gitlab.example/other/widget.git' });
    const { k, key } = await keyOf(c);
    assert.equal(key, `local/${USER}/widget`);
    assert.equal(k.forgeRemote, undefined);
  });

  it('--source and --org override the origin', async () => {
    const c = setup({ origin: 'https://github.com/Acme/widget.git' });
    assert.equal((await keyOf(c, { source: 'local', org: 'someone' })).key, 'local/someone/widget');
  });

  it('--source GitHub --org on a checkout with no origin', async () => {
    const c = setup();
    assert.equal((await keyOf(c, { source: 'GitHub', org: 'Acme' })).key, 'GitHub/Acme/widget');
  });

  for (const [url, want] of [
    ['https://github.com/Acme/widget.git', { org: 'Acme', repo: 'widget' }],
    ['https://github.com/Acme/widget/', { org: 'Acme', repo: 'widget' }],
    ['git@github.com:Acme/widget', { org: 'Acme', repo: 'widget' }],
    ['ssh://git@github.com/Acme/widget', { org: 'Acme', repo: 'widget' }],
    ['https://github.com.evil.example/Acme/widget.git', undefined],
    ['https://evil.example/github.com/Acme/widget.git', undefined],
    ['https://gitlab.example/Acme/widget.git', undefined],
    ['/srv/git/widget.git', undefined],
  ] as const) {
    it(`githubRepo(${url}) → ${want ? `${want.org}/${want.repo}` : 'undefined'}`, () => {
      assert.deepEqual(githubRepo(url), want);
    });
  }
});

describe('readCheckout and projectKeyFor: refusals', { timeout: 60_000 }, () => {
  async function refused(c: Ctx, keyword: RegExp, given = c.checkout, flags: { source?: string; org?: string } = {}): Promise<void> {
    const before = configOf(c);
    await assert.rejects(async () => keyOf(c, flags, given), (err: Error) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, keyword);
      return true;
    });
    assert.equal(configOf(c), before, "the checkout's git config changed");
  }

  it('a path that does not exist', async () => {
    const c = setup();
    await refused(c, /exist|no such/i, path.join(c.root, 'src', 'nope'));
  });

  it('a directory that is not a git checkout', async () => {
    const c = setup();
    const plain = path.join(c.root, 'plain');
    fs.mkdirSync(plain);
    await refused(c, /not a git/i, plain);
  });

  it('a bare repo given as the checkout', async () => {
    const c = setup();
    const store = bareRepo(path.join(c.root, 'store.git')); // not named "bare": the keyword must come from the message
    sh(c.checkout, ['push', '-q', store, 'main']);
    await refused(c, /bare/i, store);
  });

  it('a detached HEAD', async () => {
    const c = setup();
    sh(c.checkout, ['checkout', '-q', '--detach']);
    await refused(c, /detached|branch/i);
  });

  it('a checkout whose name fails the project-name rule', async () => {
    await refused(setup({ name: 'my widget' }), /name/i);
  });

  it("a checkout whose name ends in .merge (it would read as a merge file's stem)", async () => {
    await refused(setup({ name: 'widget.merge' }), /merge|name/i);
  });

  it('a GitHub origin whose org fails the name rule', async () => {
    await refused(setup({ origin: 'https://github.com/-Acme/widget.git' }), /name|org/i);
  });

  for (const [what, flags, keyword] of [
    ['--source given alone', { source: 'local' }, /org/i],
    ['--org given alone', { org: 'Acme' }, /source/i],
    ['--source other than local|GitHub', { source: 'gitlab', org: 'Acme' }, /source|gitlab/i],
    ['an --org with a slash', { source: 'GitHub', org: 'bad/org' }, /org/i],
    ['an --org of ..', { source: 'local', org: '..' }, /org|\.\./i],
    ['an --org starting with -', { source: 'local', org: '-x' }, /org|name/i],
  ] as const) {
    it(what, async () => {
      await refused(setup(), keyword, undefined, flags);
    });
  }
});

describe("readCheckout runs nothing from the checkout, the owner's config or fleetd's process env (G76)", { timeout: 60_000 }, () => {
  it('hooks, core.fsmonitor, filters, textconv and a merge driver in the checkout: read, nothing runs', async () => {
    const c = setup();
    commit(c.checkout, { '.gitattributes': 'a.txt filter=lfs diff=x merge=x\n' }, 'attributes');
    for (const h of ['pre-push', 'reference-transaction', 'post-index-change', 'post-checkout']) plantHook(path.join(c.checkout, '.git', 'hooks'), h, c.marker);
    sh(c.checkout, ['config', 'core.fsmonitor', markerScript(path.join(c.root, 'fsm.sh'), c.marker, 'fsmonitor')]);
    sh(c.checkout, ['config', 'filter.lfs.clean', markerScript(path.join(c.root, 'clean.sh'), c.marker, 'filter-clean')]);
    sh(c.checkout, ['config', 'filter.lfs.smudge', markerScript(path.join(c.root, 'smudge.sh'), c.marker, 'filter-smudge')]);
    sh(c.checkout, ['config', 'diff.x.textconv', markerScript(path.join(c.root, 'textconv.sh'), c.marker, 'textconv')]);
    sh(c.checkout, ['config', 'merge.x.driver', `${markerScript(path.join(c.root, 'merge.sh'), c.marker, 'merge-driver')} %O %A %B`]);
    sh(c.checkout, ['config', 'branch.main.remote', 'origin']);
    // Controls under plain git: the plants fire.
    sh(c.checkout, ['update-ref', 'refs/heads/control', 'HEAD']);
    fs.appendFileSync(path.join(c.checkout, 'a.txt'), 'changed for the control\n');
    gitTry(c.checkout, ['status', '--porcelain']);
    gitTry(c.checkout, ['diff']);
    gitTry(c.checkout, ['add', 'a.txt']);
    for (const tag of ['reference-transaction', 'fsmonitor', 'filter-clean', 'textconv'])
      assert.ok(markerLines(c.marker).includes(tag), `control: ${tag} does not fire under plain git`);
    sh(c.checkout, ['reset', '-q', '--hard']);
    sh(c.checkout, ['update-ref', '-d', 'refs/heads/control']);
    fs.rmSync(c.marker);
    const before = configOf(c);

    const { co, key } = await keyOf(c);
    assert.equal(key, `local/${USER}/widget`);
    assert.equal(co.branch, 'main');
    assert.equal(configOf(c), before, "the checkout's git config changed");
    assertNothingRan(c);
  });

  it("GIT_DIR, GIT_WORK_TREE and GIT_CONFIG_COUNT in fleetd's process env change nothing", async () => {
    const c = setup();
    const decoy = scaf(path.join(c.root, 'decoy'), { branch: 'decoy-branch' });
    const fsm = markerScript(path.join(c.root, 'env-fsm.sh'), c.marker, 'env-fsmonitor');
    const injected: Record<string, string> = {
      GIT_DIR: decoy.gitDir, GIT_WORK_TREE: decoy.dir,
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: fsm,
    };
    const prev: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(injected)) { prev[k] = process.env[k]; process.env[k] = v; }
    let co;
    try {
      co = await readCheckout(c.checkout);
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    assert.equal(co.top, fs.realpathSync(c.checkout), 'the read went to GIT_DIR/GIT_WORK_TREE from the process env');
    assert.equal(co.branch, 'main');
    assertNothingRan(c);
  });
});
