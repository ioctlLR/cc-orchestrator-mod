// 7f: wire.ts starts the GitHub token checks beside the Anthropic ones (STEP-7-PLAN §3 7f: `src/daemon/wire.ts`
// "start and stop the probe beside startTokenExpiryChecks", "issues"; G541, G440; DESIGN §2b "a renewal coming due
// raising an issue, as for the Anthropic tokens").
//
// Seam: wireFleetd (src/daemon/wire.ts) calls startGithubTokenChecks (src/runners/github-token.ts, header of
// test/runners/github-token.test.ts) with { paths, config, clock, issues, uid } where it calls startTokenExpiryChecks,
// and stops it in the same component's stop. The default probe runs the real gh() (forge.ts), so `gh` here is a fake
// this file lays first on PATH (never the network, never /usr/bin/gh).
//
// Rules pinned [source]:
//   W1 in one world, at start: owner's GitHub token expiring in 10 days (the fake's expiration header) raises the
//      engineer's `github-token-expiry:owner`, and owner's Anthropic token with an mtime 340 days old raises
//      `token-expiry:owner`: both kinds of the expiry path together. One TOKEN_EXPIRY_CHECK_MS later (the world's
//      clock) each issue gets a second event and gh runs again; after d.stop() both daily timers are cleared and a
//      later day runs no gh [§3 7f "issues", "start and stop the probe"; G440; G541].
//   W2 a rejected GitHub token (HTTP 401) raises the engineer's `github-token:owner` [G541].
//   W3 an unreachable GitHub (a network failure) raises no GitHub issue; fleetd logs a line naming GitHub and the
//      account, and the test waits on that line [G541 "logged only"].
//   W4 the probe ran as `gh api --include rate_limit` with GH_TOKEN and the token in no argv; after each case the
//      token is in no file under the state dir and no line fleetd wrote to stderr [DESIGN §2b; §3 7f].
// The world's clock (DayClock below): real time plus a skew, real timers, except that every interval of
// TOKEN_EXPIRY_CHECK_MS is held by the test and fired by nextDay() (the whole daemon on a FakeClock would stall the
// rest of fleetd's timers; wiring.test.ts W9 uses a skew clock for the same reason).
// Fails today: nothing in wire.ts runs gh, so no GitHub issue is ever raised (W1, W2, and W4's "the probe ran").

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TOKEN_EXPIRY_CHECK_MS } from '../../src/anthropic/down.ts';
import type { Store } from '../../src/store/store.ts';
import { realClock, type Clock, type TimerHandle } from '../../src/util/clock.ts';
import { closeWorlds, part, until, world, type W } from './wiring-rig.ts';

const TOKEN = 'ghp-FAKE-test-token';
const DAY = 24 * 60 * 60 * 1000;

/** Real time plus a skew, real timers; the daily intervals (TOKEN_EXPIRY_CHECK_MS) held and fired by nextDay(). */
class DayClock implements Clock {
  skew = 0;
  readonly daily = new Map<TimerHandle, () => void>();
  now(): number { return Date.now() + this.skew; }
  setTimeout(fn: () => void, ms: number): TimerHandle { return realClock.setTimeout(fn, ms); }
  clearTimeout(h: TimerHandle): void { realClock.clearTimeout(h); }
  setInterval(fn: () => void, ms: number): TimerHandle {
    if (ms !== TOKEN_EXPIRY_CHECK_MS) return realClock.setInterval(fn, ms);
    const h = {};
    this.daily.set(h, fn);
    return h;
  }
  clearInterval(h: TimerHandle): void {
    if (!this.daily.delete(h)) realClock.clearInterval(h);
  }
  nextDay(): void {
    this.skew += TOKEN_EXPIRY_CHECK_MS;
    for (const fn of [...this.daily.values()]) fn();
  }
}

const FAKE_GH = `#!/usr/bin/node
const fs = require('node:fs'), path = require('node:path');
fs.appendFileSync(path.join(__dirname, 'gh.jsonl'), JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n');
const sc = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'));
if (sc.stdout) process.stdout.write(sc.stdout);
if (sc.stderr) process.stderr.write(sc.stderr);
process.exitCode = sc.code ?? 0;
`;

let ghDir = '';
let savedPath: string | undefined;
before(() => {
  ghDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-7f-wgh-')));
  fs.writeFileSync(path.join(ghDir, 'gh'), FAKE_GH, { mode: 0o755 });
  savedPath = process.env.PATH;
  process.env.PATH = `${ghDir}:${savedPath ?? '/usr/bin:/bin'}`;
});
after(() => { fs.rmSync(ghDir, { recursive: true, force: true }); process.env.PATH = savedPath; });

interface Rec { argv: string[]; env: Record<string, string> }
const calls = (): Rec[] => {
  try { return fs.readFileSync(path.join(ghDir, 'gh.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Rec); } catch { return []; }
};
function scenario(sc: { stdout?: string; stderr?: string; code?: number }): void {
  fs.writeFileSync(path.join(ghDir, 'scenario.json'), JSON.stringify(sc));
  fs.rmSync(path.join(ghDir, 'gh.jsonl'), { force: true });
}
/** `YYYY-MM-DD HH:MM:SS UTC`, as GitHub sends the expiration. */
const ghDate = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
const expiringIn = (days: number) => ({
  stdout: ['HTTP/2.0 200 OK', `Github-Authentication-Token-Expiration: ${ghDate(Date.now() + days * DAY)}`, '', '{}'].join('\r\n') + '\n', code: 0,
});
const REJECTED = { stdout: 'HTTP/2.0 401 Unauthorized\r\n\r\n{"message":"Bad credentials"}\n', stderr: 'gh: Bad credentials (HTTP 401)\n', code: 1 };
const NETWORK = { stderr: 'error connecting to api.github.com\n', code: 1 };

// ---- stderr capture ----
let stderr: string[] = [];
let restoreStderr: (() => void) | undefined;
beforeEach(() => {
  stderr = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  restoreStderr = () => { process.stderr.write = orig; };
});
afterEach(async () => {
  await closeWorlds();
  restoreStderr?.();
  restoreStderr = undefined;
});

/** W4: the token in no file under the state dir and no stderr line. */
function tokenSweep(w: W): void {
  const hits: string[] = [];
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile() && fs.readFileSync(f).includes(TOKEN)) hits.push(path.relative(w.p.stateDir, f));
    }
  };
  walk(w.p.stateDir);
  assert.deepEqual(hits, [], 'the token under the state dir');
  assert.deepEqual(stderr.join('').split('\n').filter((l) => l.includes(TOKEN)), [], 'the token in a log line');
}

function githubFile(w: W): void {
  const f = path.join(w.args.configDir, 'accounts', 'owner.github');
  fs.writeFileSync(f, `${TOKEN}\n`, { mode: 0o600 });
  fs.chmodSync(f, 0o600);
}

const open = (store: Store, key: string) => store.issues.open('owner').filter((i) => i.standalone_key === key);

function assertProbed(): void {
  const c = calls();
  assert.ok(c.length >= 1, 'the probe ran gh');
  for (const r of c) {
    assert.deepEqual(r.argv, ['api', '--include', 'rate_limit']);
    assert.equal(r.env.GH_TOKEN, TOKEN);
    assert.ok(!JSON.stringify(r.argv).includes(TOKEN));
  }
}

describe('W1–W4: the GitHub checks start with fleetd', { timeout: 60_000 }, () => {
  it('W1: both expiry kinds at start, again one day later on the world\'s clock; none after stop()', async () => {
    scenario(expiringIn(10));
    const clock = new DayClock();
    const w = await world({ clock, token: { mtimeMs: Date.now() - 340 * DAY } });
    githubFile(w);
    await w.d.start();
    const store = part(w, 'store') as Store;
    await until('the token-expiry issue', () => open(store, 'token-expiry:owner').length === 1, 10_000);   // control: built today
    await until('the github-token-expiry issue', () => open(store, 'github-token-expiry:owner').length === 1, 10_000);
    assert.equal(open(store, 'github-token:owner').length, 0, 'not rejected');
    assertProbed();
    const events = (key: string): number => store.issues.events(open(store, key)[0]!.id).length;
    assert.equal(events('github-token-expiry:owner'), 1);
    const ghRuns = calls().length;
    assert.ok(clock.daily.size >= 2, `harness: the Anthropic and the GitHub daily checks hold the clock (${clock.daily.size})`);
    clock.nextDay();
    await until('the second gh run', () => calls().length > ghRuns, 10_000);
    await until('the GitHub issue raised again', () => events('github-token-expiry:owner') === 2, 10_000);
    assert.equal(events('token-expiry:owner'), 2, 'the Anthropic issue raised again too');
    assert.equal(open(store, 'github-token-expiry:owner').length, 1, 'the same issue');
    await w.d.stop();
    assert.equal(clock.daily.size, 0, 'both daily timers cleared by stop()');
    const after = calls().length;
    clock.nextDay();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(calls().length, after, 'no gh after stop()');
    tokenSweep(w);
  });

  it('W2: a rejected GitHub token raises github-token:owner', async () => {
    scenario(REJECTED);
    const w = await world({ token: true });
    githubFile(w);
    await w.d.start();
    const store = part(w, 'store') as Store;
    await until('the github-token issue', () => open(store, 'github-token:owner').length === 1, 10_000);
    assert.equal(open(store, 'github-token-expiry:owner').length, 0);
    assertProbed();
    tokenSweep(w);
  });

  it('W3: an unreachable GitHub raises no GitHub issue (control: gh was run)', async () => {
    scenario(NETWORK);
    const w = await world({ token: true });
    githubFile(w);
    await w.d.start();
    await until('the probe', () => calls().length >= 1, 10_000);
    await until('fleetd\'s log line for the unreachable probe',
      () => stderr.join('').split('\n').some((l) => /github/i.test(l) && l.includes('owner')), 10_000);
    const store = part(w, 'store') as Store;
    assert.equal(open(store, 'github-token:owner').length + open(store, 'github-token-expiry:owner').length, 0);
    assertProbed();
    tokenSweep(w);
  });
});
