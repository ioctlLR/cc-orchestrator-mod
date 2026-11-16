// 7f: the GitHub token file's rules and the credential helper's base URL (STEP-7-PLAN §2.3, §3 7f; G540, G542;
// DESIGN §2b "GitHub", §12 accounts/<name>.github).
//
// Seam (src/runners/forge.ts, changed; src/anthropic/token.ts unchanged):
//   readGithubToken(p: Paths, account: AccountName, o?: { uid?: number }): string | undefined
//     undefined when the file is missing; otherwise readToken's file rules (src/anthropic/token.ts): a symlink (the
//     file or accounts/), a non-regular file, an owner other than o.uid (default process.getuid()), a mode wider than
//     0600, an empty (or whitespace-only) file, a file over TOKEN_FILE_MAX_BYTES or one not holding printable ASCII
//     with no space → throws TokenFileError with issue `github-file:<account>`, account = the account, reason
//     'symlink' | 'not-regular' | 'owner' | 'mode' | 'empty' | 'malformed'; the message names the remedy
//     `fleet github-token set <account>` (never `fleet token set`, which would overwrite the Anthropic token: so
//     token.ts's refuse() text cannot be reused as is) and never holds the token. A good file reads trimmed.
//   credentialArgs(p, account, base = 'https://github.com'): string[]
//     the default gives today's argv exactly; `base` keys the helper `credential.<base>.helper=`.
//
// Rules pinned [source]:
//   F1 readGithubToken applies readToken's file rules; issue `github-file:<a>`; remedy `fleet github-token set <a>`
//      [§3 7f; §2.3; G540; remedy: 7f test review].
//   F2 land, merge and the CI poll name the refusal's reason, not "missing or empty", and do nothing with the
//      token: no push, no gh, one engineer issue whose text names `fleet github-token set <a>` [§3 7f "land, merge and
//      the CI poll name that reason"]. merge.ts's forge poll logs a refused token for one project and goes on polling
//      the others (ruling, 7f test review: the refusal's issue covers the engineer).
//   F3 credentialArgs' base, default github.com, so every existing argv is unchanged [§3 7f; G542].
//   F4 the config dir, hence accounts/<a>.github, is masked in an ESA job's line [DESIGN §2b "neither reaches a
//      sandbox"; §3 7f masks]. A script run's LineSpec masks the config dir already (test/runners/run.test.ts:218),
//      not repeated here; an Anthropic agent's line masks it too (test/anthropic/launch.test.ts:352). F4 passes today
//      by design (a regression pin).
//
// The token is `ghp-FAKE-test-token`: it appears in no issue, error message or argv.
// Fails today: F1 (no file checks: a wide mode, a link, a FIFO or a foreign uid reads or returns undefined
// instead of throwing; an empty file is undefined, an oversize or malformed one read), F2 (land, merge and the CI
// poll proceed with a 0644 file; the forge poll runs gh with it), F3 (the base is ignored).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TokenFileError } from '../../src/anthropic/token.ts';
import { credentialArgs, githubToken, githubTokenFile, readGithubToken } from '../../src/runners/forge.ts';
import { Land } from '../../src/runners/land.ts';
import { Merge } from '../../src/runners/merge.ts';
import { ExternalChecks } from '../../src/runners/external.ts';
import { DiskArtifacts } from '../../src/ports/artifacts.ts';
import { WakeQueue } from '../../src/wakes/queue.ts';
import { buildEsaConfig } from '../../src/router/esa-config.ts';
import { paths } from '../../src/daemon/paths.ts';
import { seedPipeline } from '../helpers/store.ts';
import { sh, until } from '../helpers/git-repo.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { makeConfig, makePaths } from '../router/fixtures.ts';
import {
  PR_KEY, SAM_KEY, BUILD_KEY, SKIP, allText, fixture, forgeFor, ghCalls, node, seedSpec, shims, splitGit, type Fx,
} from './fixture-6d.ts';

const TOKEN = 'ghp-FAKE-test-token';
const MY_UID = process.getuid!();
const s = shims();

function configDir(): { p: ReturnType<typeof paths>; file: string } {
  const root = fs.realpathSync(tmpDir('fleetd-7f-forge-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  fs.mkdirSync(path.join(p.configDir, 'accounts'), { recursive: true, mode: 0o750 });
  return { p, file: githubTokenFile(p, 'owner') };
}

function write(file: string, mode = 0o600, body = `${TOKEN}\n`): void {
  fs.writeFileSync(file, body, { mode });
  fs.chmodSync(file, mode);
}

function refused(f: () => unknown, reason: string): void {
  let err: unknown;
  try { f(); } catch (e) { err = e; }
  assert.ok(err instanceof TokenFileError, `a TokenFileError (${reason}), got ${String(err)}`);
  assert.equal(err.reason, reason);
  assert.equal(err.account, 'owner');
  assert.equal(err.issue, 'github-file:owner');
  assert.ok(!allText({ m: err.message, s: err.stack }).includes(TOKEN), 'the error never holds the token');
  assert.ok(err.message.includes('fleet github-token set owner'), `the remedy is github-token set: ${err.message}`);
  assert.ok(!err.message.includes('fleet token set'), 'never `fleet token set` (it would overwrite owner.token)');
}

describe('F1: readGithubToken applies readToken\'s file rules', () => {
  it('a good 0600 file reads trimmed; 0400 too; a missing file is undefined (control for the rows below)', () => {
    const { p, file } = configDir();
    assert.equal(readGithubToken(p, 'owner'), undefined);
    write(file, 0o600, `  ${TOKEN}\n\n`);
    assert.equal(readGithubToken(p, 'owner'), TOKEN);
    fs.chmodSync(file, 0o400);
    assert.equal(readGithubToken(p, 'owner'), TOKEN);
  });

  it('trims only C-locale whitespace, as the helper\'s tr -d \'[:space:]\' (review row): a NBSP at an edge is malformed', () => {
    const { p, file } = configDir();
    write(file, 0o600, `\t${TOKEN}\r\n`);
    assert.equal(readGithubToken(p, 'owner'), TOKEN);
    fs.writeFileSync(file, Buffer.concat([Buffer.from(TOKEN), Buffer.from([0xa0, 0x0a])]));
    refused(() => readGithubToken(p, 'owner'), 'malformed');
  });

  for (const mode of [0o644, 0o640, 0o660, 0o604, 0o700]) {
    it(`mode ${mode.toString(8)} → 'mode'`, () => {
      const { p, file } = configDir();
      write(file, mode);
      refused(() => readGithubToken(p, 'owner'), 'mode');
    });
  }

  for (const [name, body, reason] of [
    ['an empty file', '', 'empty'],
    ['a whitespace-only file', ' \n\t\n', 'empty'],
    ['an oversize file', `${TOKEN}${'x'.repeat(5000)}\n`, 'malformed'],
    ['an inner space', `${TOKEN} second-word\n`, 'malformed'],
    ['a control character', `${TOKEN}\u0001x\n`, 'malformed'],
  ] as const) {
    it(`${name} → '${reason}'`, () => {
      const { p, file } = configDir();
      write(file, 0o600, body);
      refused(() => readGithubToken(p, 'owner'), reason);
    });
  }

  it('a symbolic link to a good file → \'symlink\' (control: the target reads)', () => {
    const { p, file } = configDir();
    const real = path.join(path.dirname(p.configDir), 'real.github');
    write(real);
    fs.symlinkSync(real, file);
    refused(() => readGithubToken(p, 'owner'), 'symlink');
  });

  it('accounts/ as a symbolic link → \'symlink\'', () => {
    const { p } = configDir();
    const real = path.join(path.dirname(p.configDir), 'real-accounts');
    fs.mkdirSync(real);
    write(path.join(real, 'owner.github'));
    fs.rmSync(path.join(p.configDir, 'accounts'), { recursive: true });
    fs.symlinkSync(real, path.join(p.configDir, 'accounts'));
    refused(() => readGithubToken(p, 'owner'), 'symlink');
  });

  it('a FIFO or a directory → \'not-regular\', never blocking', () => {
    const { p, file } = configDir();
    assert.equal(spawnSync('mkfifo', ['-m', '600', file]).status, 0, 'harness: mkfifo');
    refused(() => readGithubToken(p, 'owner'), 'not-regular');
    fs.rmSync(file);
    fs.mkdirSync(file, { mode: 0o700 });
    refused(() => readGithubToken(p, 'owner'), 'not-regular');
  });

  it('owned by another uid → \'owner\' (o.uid stands in for a chown); control: our uid reads', () => {
    const { p, file } = configDir();
    write(file);
    assert.equal(readGithubToken(p, 'owner', { uid: MY_UID }), TOKEN);
    refused(() => readGithubToken(p, 'owner', { uid: MY_UID + 1 }), 'owner');
  });
});

describe('F3: credentialArgs\' base URL (G542)', () => {
  it('the default is https://github.com, the argv unchanged; a base keys the helper to it; only the path in argv', () => {
    const { p, file } = configDir();
    write(file);
    const def = credentialArgs(p, 'owner');
    assert.deepEqual(credentialArgs(p, 'owner', 'https://github.com'), def);
    assert.ok(def.some((a) => a.startsWith('credential.https://github.com.helper=')), JSON.stringify(def));
    const local = credentialArgs(p, 'owner', 'http://127.0.0.1:8080');
    assert.deepEqual(local.slice(0, 2), ['-c', 'credential.helper='], 'the helper list reset first');
    assert.ok(local.some((a) => a.startsWith('credential.http://127.0.0.1:8080.helper=!')), JSON.stringify(local));
    assert.ok(!local.some((a) => a.includes('github.com')), 'no github.com helper for another base');
    assert.ok(local.join(' ').includes(file), 'the file path is in argv');
    assert.ok(!allText([def, local]).includes(TOKEN), 'the token is not');
  });
});

describe('F4: the config dir is masked in an ESA job (DESIGN §2b)', () => {
  it('a config dir holding accounts/owner.github is in sandbox.masked_paths', () => {
    const { p, file } = configDir();
    write(file);
    const masks = buildEsaConfig(makeConfig(), makePaths(p.stateDir, p.configDir, p.socket)).sandbox.masked_paths;
    assert.ok(masks.some((m) => { const r = path.relative(m, file); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); }),
      `a mask covers ${file}: ${JSON.stringify(masks)}`);
  });
});

// ---- F2: the callers name the refusal ----

/** The owner's token file replaced by TOKEN at a mode readToken refuses. */
function loosen(fx: Fx): void {
  write(fx.tokenFile('owner'), 0o644);
}
const pushes = (fx: Fx) => fx.fleetGit().filter((r) => splitGit(r.argv).args[0] === 'push');
function oneReasonIssue(fx: Fx): void {
  assert.equal(fx.raised.length, 1, JSON.stringify(fx.raised));
  const i = fx.raised[0]!;
  assert.equal(i.account, 'owner', 'the engineer');
  const text = `${i.title}\n${i.text}`;
  assert.match(text, /0600/, 'names the mode rule');
  assert.match(text, /owner\.github/, 'names the file');
  assert.doesNotMatch(text, /missing or empty/);
  assert.ok(!allText(fx.raised).includes(TOKEN), 'no issue holds the token');
  assert.ok(text.includes('fleet github-token set owner'), `the remedy is github-token set: ${text}`);
  assert.ok(!text.includes('fleet token set'), 'never `fleet token set` (it would overwrite owner.token)');
}

describe('F2: land, merge and the CI poll name the refusal', { skip: SKIP, timeout: 120_000 }, () => {
  const KEYS = [BUILD_KEY, PR_KEY, SAM_KEY];

  it('land pr with a 0644 token file: ok:false, no push, no gh, one engineer issue naming the reason', async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, PR_KEY, { token: TOKEN });
    loosen(fx);
    const sp = await seedSpec(fx, PR_KEY);
    const land = new Land({
      paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt,
      runner: { run: async () => { throw new Error('no build run on a pr land'); } },
      artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }), issues: fx.issues,
    });
    const ev = await land.run(sp.land);
    assert.equal(ev.ok, false, JSON.stringify(ev));
    assert.equal(pushes(fx).length, 0, 'nothing pushed');
    assert.equal(ghCalls(s).length, 0, 'no gh');
    oneReasonIssue(fx);
  });

  it('merge pr with a 0644 token file: failed, no gh, one engineer issue naming the reason', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    const branch = `fleet/spec/${sp.root}`;
    // Control: a forge that would merge (an open PR on the spec head, the fake gh taking TOKEN).
    sh(fx.clone[PR_KEY]!, ['push', '-q', fx.forge[PR_KEY]!, `refs/heads/${branch}:refs/heads/${branch}`]);
    forgeFor(fx, PR_KEY, { token: TOKEN, prs: [{ number: 3, head: branch, base: 'main', state: 'OPEN', url: 'https://github.com/acme/widget/pull/3' }] });
    loosen(fx);
    const merge = new Merge({
      paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt,
      runner: { exclusive: async <T>(_root: number, fn: () => Promise<T>): Promise<T> => fn() },
      wakes: new WakeQueue(fx.store), artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }), issues: fx.issues,
      events: { handle: async () => {} }, clock: fx.clock, intervalMs: 60_000,
    });
    const o = await merge.run(sp.merge);
    assert.equal(o.kind, 'failed', JSON.stringify(o));
    assert.equal(ghCalls(s).length, 0, 'no gh');
    oneReasonIssue(fx);
  });

  it('the CI poll with a 0644 token file: no gh, one engineer issue naming the reason, never a success', async () => {
    const fx = fixture(s, { keys: KEYS });
    const BRANCH = 'fleet/spec/77';
    const url = 'https://github.com/acme/widget/pull/1';
    forgeFor(fx, PR_KEY, { token: TOKEN, prs: [{ number: 1, head: BRANCH, base: 'main', state: 'OPEN', url }], checks: { [BRANCH]: [{ name: 'test', bucket: 'pass' }] } });
    loosen(fx);
    const root = seedPipeline(fx.store, { template: 'qa', project: PR_KEY, account: 'owner' });
    new DiskArtifacts({ store: fx.store, paths: fx.p }).writeArtifact(fx.store.tasks.get(root)!, 'qa-run',
      { kind: 'pr', number: 1, url, branch: BRANCH, head: 'f'.repeat(40) });
    const t = node(fx, root, 'ci', 'check', { kind: 'external', name: 'ci' }, 'running', ['qa-run']);
    const events: { kind: string; status?: string }[] = [];
    const ext = new ExternalChecks({
      paths: fx.p, store: fx.store, config: () => fx.cfg, artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }),
      issues: fx.issues, events: { handle: async (ev) => { events.push(ev as { kind: string }); } }, clock: fx.clock, intervalMs: 30_000,
    });
    ext.pollExternal(t);
    fx.clock.advance(30_000);
    await until(() => fx.raised.length > 0 || ghCalls(s).length > 0, 10_000);
    ext.stop();
    assert.equal(ghCalls(s).length, 0, 'no gh');
    assert.ok(!events.some((e) => e.kind === 'external' && e.status === 'success'));
    oneReasonIssue(fx);
  });

  it('the forge poll: a refused token for one project is skipped (no gh with it); the other project is still polled and answered', async () => {
    const fx = fixture(s, { keys: KEYS });
    const merge = new Merge({
      paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt,
      runner: { exclusive: async <T>(_root: number, fn: () => Promise<T>): Promise<T> => fn() },
      wakes: new WakeQueue(fx.store), artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }), issues: fx.issues,
      events: { handle: async () => {} }, clock: fx.clock, intervalMs: 60_000,
    });
    // Seeded first, so a poll that stops at the refusal never reaches the second person's project.
    const mine = await seedSpec(fx, PR_KEY, { approval: 'needs-approval' });
    const hers = await seedSpec(fx, SAM_KEY, { approval: 'needs-approval' });
    for (const [key, sp] of [[PR_KEY, mine], [SAM_KEY, hers]] as const) {
      const branch = `fleet/spec/${sp.root}`;
      sh(fx.clone[key]!, ['push', '-q', fx.forge[key]!, `refs/heads/${branch}:refs/heads/${branch}`]);
    }
    const herBranch = `fleet/spec/${hers.root}`;
    forgeFor(fx, SAM_KEY, { prs: [{ number: 5, head: herBranch, base: 'main', state: 'MERGED', url: 'https://github.com/sam/notes/pull/5' }] });
    loosen(fx);   // the owner's file, the one PR_KEY polls with
    const answered = await merge.pollForge();
    assert.deepEqual(answered, [hers.approval.id], 'the second person\'s merged PR is answered');
    const repos = ghCalls(s).map((c) => { const i = c.argv.indexOf('--repo'); return i >= 0 ? c.argv[i + 1] : undefined; });
    assert.ok(!repos.includes('acme/widget'), `no gh with the refused token: ${JSON.stringify(repos)}`);
    assert.ok(repos.includes('sam/notes'), 'the other project polled');
    assert.ok(!allText(ghCalls(s)).includes(TOKEN), 'the refused token reached no gh');
  });
});

// Owner's ruling, 2026-11-05: a token per GitHub user or org. A project whose org has accounts/<a>@<org>.github uses
// it; otherwise accounts/<a>.github serves it. The org comes from the key, lowercased.
describe('per-org tokens (owner, 2026-11-05)', () => {
  it('githubToken and credentialArgs pick <a>@<org>.github for that org, <a>.github for any other; a refused org file is never passed over', () => {
    const { p, file } = configDir();
    const org = githubTokenFile(p, 'owner', 'nvorbis');
    write(file, 0o600, 'ghp-default\n');
    write(org, 0o600, 'ghp-org\n');
    assert.deepEqual(githubToken(p, 'owner', 'GitHub/NVorbis/NVorbis'), { token: 'ghp-org' });
    assert.deepEqual(githubToken(p, 'owner', 'GitHub/ioctlLR/composer-meter'), { token: 'ghp-default' });
    assert.deepEqual(githubToken(p, 'owner'), { token: 'ghp-default' });
    assert.ok(credentialArgs(p, 'owner', undefined, 'GitHub/NVorbis/NVorbis').join(' ').includes(org));
    assert.ok(credentialArgs(p, 'owner', undefined, 'GitHub/other/x').join(' ').includes(`'${file}'`));
    fs.chmodSync(org, 0o644);
    const got = githubToken(p, 'owner', 'GitHub/NVorbis/NVorbis');
    assert.ok('why' in got && got.why.includes('owner@nvorbis.github') && got.why.includes('refused'), JSON.stringify(got));
    assert.ok(!JSON.stringify(got).includes('ghp-'));
  });

  it('with neither file, the reason names both', () => {
    const { p } = configDir();
    const got = githubToken(p, 'owner', 'GitHub/NVorbis/NVorbis');
    assert.ok('why' in got && got.why.includes('accounts/owner@nvorbis.github') && got.why.includes('accounts/owner.github'), JSON.stringify(got));
  });
});
