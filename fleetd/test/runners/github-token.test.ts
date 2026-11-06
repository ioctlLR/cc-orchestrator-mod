// 7f: the GitHub token probe and its engineer issues (STEP-7-PLAN §2.3, §3 7f "probe" and "issues"; G541; DESIGN §2b
// "a renewal coming due raising an issue, as for the Anthropic tokens"; G440 for the Anthropic half).
//
// Seam (src/runners/github-token.ts, new):
//   export interface GithubProbe { account: AccountName; status: 'ok' | 'rejected' | 'unreachable' | 'no-token'; expiresAt?: number }
//   export async function probeGithubToken(p: Paths, account: AccountName, o?: { gh?: typeof gh; uid?: number }): Promise<GithubProbe>
//     reads the token with readGithubToken(p, account, { uid }) (forge.ts); none → 'no-token' and no gh run; a refused
//     file → TokenFileError (thrown, or however the implementer carries it to checkGithubTokens) and no gh run (G561). Otherwise runs, through forge.ts's
//     gh() (GH_TOKEN in an env built from nothing), exactly `gh api --include rate_limit` (no rate cost). stdout is gh's
//     `--include` form: a status line `HTTP/<v> <code> <text>`, header lines (`\r\n` or `\n`), a blank line, the body.
//       status 200 → 'ok'; a `github-authentication-token-expiration: <YYYY-MM-DD HH:MM:SS> UTC` header, its name in any
//         case (gh prints Go's canonical `Github-Authentication-Token-Expiration`), → expiresAt = that instant (epoch ms);
//         no such header, or one whose value is empty or not that form → no expiresAt (never NaN; ruling, 7f test review).
//       status 401 (gh exits 1, stderr `gh: Bad credentials (HTTP 401)`) → 'rejected'.
//       a 5xx status (502, 503), gh not found, killed, or exiting with no status line (a network failure) → 'unreachable'
//         (ruling, 7f test review: an outage is not a token problem).
//   export function checkGithubTokens(d: TokenExpiryDeps & { paths: Paths; probe?: typeof probeGithubToken }): Promise<void>
//     for each configured account whose accounts/<a>.github exists (no file: not probed): rejected → the engineer's issue
//     standalone_key `github-token:<a>`; ok with expiresAt within policy.token_expiry_warn_days of clock.now() → the
//     engineer's `github-token-expiry:<a>` (an expiresAt already past raises it too; ruling); unreachable → a log line
//     only; a refused file (TokenFileError) → the engineer's issue standalone_key
//     `github-file:<a>`, its text naming the refusal's reason and the remedy `fleet github-token set <a>` (G561); d.uid
//     (TokenExpiryDeps.uid, fleetd's uid) is passed to the probe as o.uid. Never rejects.
//   export function startGithubTokenChecks(d: same): { stop(): void }
//     checkGithubTokens at once, then every TOKEN_EXPIRY_CHECK_MS (src/anthropic/down.ts) on d.clock, until stop().
//   (`paths` is the whole Paths, not TokenExpiryDeps' Pick<'configDir'>: gh() keeps its home under the state dir.)
//
// Rules pinned [source]:
//   P1 the probe's rows as above [§3 7f "probe"; G541].
//   P2 the token reaches gh only as GH_TOKEN: never in its argv; fleetd's own env does not reach gh; the token is in no
//      log line and no GithubProbe [§3 7f; DESIGN §2b; forge.ts's header].
//   I1 at start: an expiring token → `github-token-expiry:<a>`, a rejected one → `github-token:<a>`, both to the
//      engineer; one TOKEN_EXPIRY_CHECK_MS later each is raised again (another raiseIssue with the same key: an event on
//      the same issue, as `token-expiry`) [§3 7f "issues"; G541; down.ts checkTokenExpiry].
//   I2 no issue for an unreachable probe, a token far from expiry or without expiry, or an account with no .github file
//      (not even probed) [§3 7f; G541 "an unreachable GitHub is logged only"].
//   I3 stop() clears the timer [as startTokenExpiryChecks].
//   I4 G561 (ruled): a refused .github file is never sent to gh and raises exactly one engineer issue `github-file:<a>`
//      naming the reason (the 0600 rule; a foreign owner when d.uid is not the file's) and `fleet github-token set <a>`,
//      never `fleet token set` (that would overwrite the Anthropic token). G562 (ruled): one account's probe throwing
//      something else is logged, raises nothing, and the other accounts are still checked (I4's control).
//   Rulings (7f test review): 5xx → unreachable; a malformed or empty header → ok, no expiresAt; a past expiresAt raises.
//
// The fake gh is laid by this file (a script first on PATH) and never touches the network; the real /usr/bin/gh is never
// reached (the fake's dir is first, and the "missing" row uses a PATH with no gh at all).
// Until src/runners/github-token.ts exists this file fails to import.

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkGithubTokens, probeGithubToken, startGithubTokenChecks, type GithubProbe,
} from '../../src/runners/github-token.ts';
import { TOKEN_EXPIRY_CHECK_MS } from '../../src/anthropic/down.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { AccountName } from '../../src/domain.ts';
import type { IssueSpec } from '../../src/templates/ports.ts';
import { FakeClock } from '../helpers/clock.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { tmpDir } from '../helpers/tmp.ts';

const TOKEN = 'ghp-FAKE-test-token';
const CANARY = 'FLEET_7F_ENV_CANARY';
// Far from today, so nothing passes on the real clock by accident.
const T0 = Date.UTC(2030, 2, 1, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

// ---- the fake gh ----

const FAKE_GH = `#!/usr/bin/node
const fs = require('node:fs'), path = require('node:path');
fs.appendFileSync(path.join(__dirname, 'gh.jsonl'), JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n');
const sc = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'));
if (sc.kill) process.kill(process.pid, 'SIGKILL');
if (sc.stdout) process.stdout.write(sc.stdout);
if (sc.stderr) process.stderr.write(sc.stderr);
process.exitCode = sc.code ?? 0;
`;

let ghDir = '';
let savedPath: string | undefined;
before(() => {
  ghDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-7f-gh-')));
  fs.writeFileSync(path.join(ghDir, 'gh'), FAKE_GH, { mode: 0o755 });
  savedPath = process.env.PATH;
  process.env.PATH = `${ghDir}:/usr/bin:/bin`;
  process.env[CANARY] = 'leaked';
});
after(() => { fs.rmSync(ghDir, { recursive: true, force: true }); process.env.PATH = savedPath; delete process.env[CANARY]; });

interface Rec { argv: string[]; env: Record<string, string> }
const calls = (): Rec[] => {
  try { return fs.readFileSync(path.join(ghDir, 'gh.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Rec); } catch { return []; }
};
function scenario(sc: { stdout?: string; stderr?: string; code?: number; kill?: boolean }): void {
  fs.writeFileSync(path.join(ghDir, 'scenario.json'), JSON.stringify(sc));
  fs.rmSync(path.join(ghDir, 'gh.jsonl'), { force: true });
}

const ok = (headers: string[], eol = '\r\n'): { stdout: string; code: number } => ({
  stdout: ['HTTP/2.0 200 OK', 'Content-Type: application/json; charset=utf-8', ...headers, 'X-Ratelimit-Limit: 5000', '', '{"resources":{},"rate":{}}'].join(eol) + '\n',
  code: 0,
});
const REJECTED = {
  stdout: ['HTTP/2.0 401 Unauthorized', 'Content-Type: application/json; charset=utf-8', '', '{"message":"Bad credentials","documentation_url":"https://docs.github.com/rest","status":"401"}'].join('\r\n') + '\n',
  stderr: 'gh: Bad credentials (HTTP 401)\n', code: 1,
};
const NETWORK = { stderr: 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n', code: 1 };

// ---- stderr capture: the token in no log line ----

let stderr: string[] = [];
let restore: (() => void) | undefined;
beforeEach(() => {
  stderr = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  restore = () => { process.stderr.write = orig; };
});
afterEach(() => {
  restore?.();
  restore = undefined;
  assert.ok(!stderr.join('').includes(TOKEN), 'the token in a log line');
});

// ---- worlds ----

function cfgOf(): FleetConfig {
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, [], 'harness: the basic config loads');
  return cfg;
}

/** Paths on a temp root with accounts/<a>.github (TOKEN, `mode`) for each of `accounts`. */
function world(accounts: AccountName[] = ['owner'], mode = 0o600): Paths {
  const root = fs.realpathSync(tmpDir('fleetd-7f-probe-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  fs.mkdirSync(path.join(p.configDir, 'accounts'), { recursive: true, mode: 0o750 });
  fs.mkdirSync(p.stateDir, { recursive: true, mode: 0o750 });
  for (const a of accounts) {
    const f = path.join(p.configDir, 'accounts', `${a}.github`);
    fs.writeFileSync(f, `${TOKEN}\n`, { mode });
    fs.chmodSync(f, mode);
  }
  return p;
}

function assertProbeCall(): void {
  const c = calls();
  assert.equal(c.length, 1, 'one gh run');
  assert.deepEqual(c[0]!.argv, ['api', '--include', 'rate_limit']);
  assert.equal(c[0]!.env.GH_TOKEN, TOKEN, 'the token as GH_TOKEN');
  assert.ok(!JSON.stringify(c[0]!.argv).includes(TOKEN), 'never in argv');
  assert.equal(c[0]!.env[CANARY], undefined, "fleetd's own env does not reach gh");
}

// =================================================================================================================
describe('P1, P2: probeGithubToken through the real gh() on a fake gh', { timeout: 30_000 }, () => {
  it("an expiration header (Go's canonical case, \\r\\n) → ok with expiresAt that instant", async () => {
    const p = world();
    scenario(ok(['Github-Authentication-Token-Expiration: 2026-12-01 00:00:00 UTC']));
    const r = await probeGithubToken(p, 'owner');
    assert.deepEqual(r, { account: 'owner', status: 'ok', expiresAt: Date.UTC(2026, 11, 1) });
    assertProbeCall();
  });

  it('the header in lower case with \\n line ends reads the same', async () => {
    const p = world();
    scenario(ok(['github-authentication-token-expiration: 2027-03-15 08:30:00 UTC'], '\n'));
    const r = await probeGithubToken(p, 'owner');
    assert.equal(r.status, 'ok');
    assert.equal(r.expiresAt, Date.UTC(2027, 2, 15, 8, 30));
  });

  it('no expiration header → ok with no expiresAt', async () => {
    const p = world();
    scenario(ok([]));
    const r = await probeGithubToken(p, 'owner');
    assert.equal(r.status, 'ok');
    assert.equal(r.expiresAt, undefined);
    assert.ok(!('expiresAt' in r) || r.expiresAt === undefined);
    assertProbeCall();
  });

  it('HTTP 401 Bad credentials → rejected', async () => {
    const p = world();
    scenario(REJECTED);
    const r = await probeGithubToken(p, 'owner');
    assert.equal(r.status, 'rejected');
    assert.equal(r.expiresAt, undefined);
    assertProbeCall();
  });

  it('a network failure (exit 1, no status line) → unreachable, not rejected', async () => {
    const p = world();
    scenario(NETWORK);
    assert.equal((await probeGithubToken(p, 'owner')).status, 'unreachable');
    assertProbeCall();
  });

  it('gh killed → unreachable', async () => {
    const p = world();
    scenario({ kill: true });
    assert.equal((await probeGithubToken(p, 'owner')).status, 'unreachable');
    assert.equal(calls().length, 1, 'harness: the fake ran');
  });

  it('gh not on PATH → unreachable (control: the same world with the fake → ok)', async () => {
    const p = world();
    scenario(ok([]));
    const empty = fs.realpathSync(tmpDir('fleetd-7f-nogh-'));
    const saved = process.env.PATH;
    process.env.PATH = empty;
    try {
      assert.equal((await probeGithubToken(p, 'owner')).status, 'unreachable');
    } finally {
      process.env.PATH = saved;
    }
    assert.equal(calls().length, 0);
    assert.equal((await probeGithubToken(p, 'owner')).status, 'ok', 'control');
  });

  for (const code of [502, 503]) {
    it(`HTTP ${code} → unreachable (an outage, not a token problem; ruling)`, async () => {
      const p = world();
      scenario({ stdout: `HTTP/2.0 ${code} Service Unavailable\r\nContent-Type: text/html\r\n\r\n<html>unicorn</html>\n`, stderr: `gh: HTTP ${code}\n`, code: 1 });
      const r = await probeGithubToken(p, 'owner');
      assert.equal(r.status, 'unreachable');
      assert.equal(r.expiresAt, undefined);
      assertProbeCall();
    });
  }

  // Ruling (7f impl review 1): 403/404 on rate_limit is a token without access (org SSO, an IP allow-list) → rejected,
  // unless the answer shows a rate limit (x-ratelimit-remaining: 0, or a secondary rate limit) → unreachable.
  const status = (code: number, text: string, headers: string[], body: string, stderr = `gh: HTTP ${code}\n`) => ({
    stdout: [`HTTP/2.0 ${code} ${text}`, 'Content-Type: application/json; charset=utf-8', ...headers, '', body].join('\r\n') + '\n', stderr, code: 1,
  });
  for (const [name, sc, want] of [
    ['403 plain (SSO)', status(403, 'Forbidden', ['X-Ratelimit-Remaining: 4999'], '{"message":"Resource protected by organization SAML enforcement."}'), 'rejected'],
    ['403 with x-ratelimit-remaining: 0', status(403, 'Forbidden', ['X-Ratelimit-Remaining: 0'], '{"message":"API rate limit exceeded"}'), 'unreachable'],
    ['403 with a secondary rate limit body', status(403, 'Forbidden', [], '{"message":"You have exceeded a secondary rate limit."}'), 'unreachable'],
    ['404', status(404, 'Not Found', [], '{"message":"Not Found"}'), 'rejected'],
  ] as const) {
    it(`HTTP ${name} → ${want} (ruling)`, async () => {
      const p = world();
      scenario(sc);
      const r = await probeGithubToken(p, 'owner');
      assert.equal(r.status, want, JSON.stringify(r));
      assert.equal(r.expiresAt, undefined);
      assertProbeCall();
    });
  }

  it('an expiration header with a numeric offset (go-github #2649) → expiresAt with the offset applied (review row)', async () => {
    const p = world();
    scenario(ok(['Github-Authentication-Token-Expiration: 2023-04-26 20:23:26 +0200']));
    assert.equal((await probeGithubToken(p, 'owner')).expiresAt, Date.UTC(2023, 3, 26, 18, 23, 26));
    scenario(ok(['Github-Authentication-Token-Expiration: 2023-04-26 20:23:26 -0530']));
    assert.equal((await probeGithubToken(p, 'owner')).expiresAt, Date.UTC(2023, 3, 27, 1, 53, 26));
  });

  for (const [name, value] of [['an empty', ''], ['a malformed', 'soon'], ['a date-only', '2026-12-01']] as const) {
    it(`${name} expiration header → ok with no expiresAt, never NaN (ruling)`, async () => {
      const p = world();
      scenario(ok([`Github-Authentication-Token-Expiration: ${value}`]));
      const r = await probeGithubToken(p, 'owner');
      assert.equal(r.status, 'ok');
      assert.equal(r.expiresAt, undefined, JSON.stringify(r));
      assert.ok(!JSON.stringify(r).includes('null'), 'no NaN (JSON null) in the probe');
    });
  }

  it('no .github file → no-token, no gh run', async () => {
    const p = world([]);
    scenario(ok([]));
    assert.deepEqual(await probeGithubToken(p, 'owner'), { account: 'owner', status: 'no-token' });
    assert.equal(calls().length, 0);
  });

  it('G561: a refused file (mode 0644) is never sent to gh', async () => {
    const p = world(['owner'], 0o644);
    scenario(ok([]));
    let r: GithubProbe | undefined;
    try { r = await probeGithubToken(p, 'owner'); } catch { r = undefined; }
    assert.equal(calls().length, 0, 'no gh run with a refused file');
    assert.notEqual(r?.status, 'ok');
    assert.ok(!JSON.stringify(r ?? {}).includes(TOKEN));
  });
});

// =================================================================================================================
describe('I1–I4: checkGithubTokens and startGithubTokenChecks on a fake clock', { timeout: 30_000 }, () => {
  const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

  function deps(p: Paths, answers: Record<string, Omit<GithubProbe, 'account'>>) {
    const cfg = cfgOf();
    const clock = new FakeClock(T0);
    const raised: IssueSpec[] = [];
    const probed: AccountName[] = [];
    const probe = async (_p: Paths, account: AccountName): Promise<GithubProbe> => {
      probed.push(account);
      return { account, ...(answers[account] ?? { status: 'unreachable' }) };
    };
    return {
      cfg, clock, raised, probed,
      d: { paths: p, config: () => cfg, clock, issues: { raiseIssue: (i: IssueSpec) => { raised.push(structuredClone(i)); } }, probe },
    };
  }
  const keys = (raised: IssueSpec[]): [string, string | undefined][] => raised.map((i) => [i.account, i.standalone_key ?? undefined]);

  it('expiring → github-token-expiry:<a>; rejected → github-token:<a>; both to the engineer', async () => {
    const p = world(['owner', 'second']);
    const { d, raised, cfg } = deps(p, {
      owner: { status: 'ok', expiresAt: T0 + (cfgOf().policy.token_expiry_warn_days - 3) * DAY },
      second: { status: 'rejected' },
    });
    assert.ok(cfg.policy.token_expiry_warn_days > 3, 'harness: a warn window');
    await checkGithubTokens(d);
    assert.deepEqual(keys(raised).sort(), [['owner', 'github-token-expiry:owner'], ['owner', 'github-token:second']]);
    assert.ok(!JSON.stringify(raised).includes(TOKEN));
  });

  it('no issue: unreachable, far from expiry, no expiry, or no .github file (that account not even probed)', async () => {
    const warn = cfgOf().policy.token_expiry_warn_days;
    for (const a of [{ status: 'unreachable' }, { status: 'ok', expiresAt: T0 + (warn + 5) * DAY }, { status: 'ok' }] as const) {
      const p = world(['owner']);
      const { d, raised, probed } = deps(p, { owner: a, second: { status: 'rejected' } });
      await checkGithubTokens(d);
      assert.deepEqual(raised, [], JSON.stringify(a));
      assert.deepEqual(probed, ['owner'], 'second has no .github file: not probed (its answer would be rejected)');
    }
  });

  it('at start, then one TOKEN_EXPIRY_CHECK_MS later each issue is raised again; stop() clears the timer', async () => {
    const p = world(['owner', 'second']);
    const warn = cfgOf().policy.token_expiry_warn_days;
    const { d, raised, clock } = deps(p, {
      owner: { status: 'ok', expiresAt: T0 + (warn - 3) * DAY },
      second: { status: 'rejected' },
    });
    const h = startGithubTokenChecks(d);
    await settle();
    assert.equal(raised.length, 2, `at start: ${JSON.stringify(keys(raised))}`);
    await clock.advanceAsync(TOKEN_EXPIRY_CHECK_MS);
    await settle();
    const counts = new Map<string, number>();
    for (const i of raised) counts.set(i.standalone_key!, (counts.get(i.standalone_key!) ?? 0) + 1);
    assert.deepEqual(Object.fromEntries(counts), { 'github-token-expiry:owner': 2, 'github-token:second': 2 }, 'raised again, same keys');
    h.stop();
    assert.equal(clock.pending, 0, 'its timer cleared');
    await clock.advanceAsync(3 * TOKEN_EXPIRY_CHECK_MS);
    await settle();
    assert.equal(raised.length, 4, 'no check after stop()');
  });

  it('a rejected issue names the HTTP status the probe saw (review row)', async () => {
    const p = world(['owner']);
    const { d, raised } = deps(p, { owner: { status: 'rejected', http: 403 } });
    await checkGithubTokens(d);
    assert.deepEqual(keys(raised), [['owner', 'github-token:owner']]);
    assert.match(raised[0]!.text, /HTTP 403/);
    assert.doesNotMatch(raised[0]!.text, /401 \(Bad credentials\)/);
  });

  it('an expiresAt already past still raises github-token-expiry (ruling)', async () => {
    const p = world(['owner']);
    const { d, raised } = deps(p, { owner: { status: 'ok', expiresAt: T0 - DAY } });
    await checkGithubTokens(d);
    assert.deepEqual(keys(raised), [['owner', 'github-token-expiry:owner']]);
  });

  it('an expiry just outside the window at start (warn + 0.5 days): nothing then, one issue a day later', async () => {
    const p = world(['owner']);
    const warn = cfgOf().policy.token_expiry_warn_days;
    const { d, raised, clock } = deps(p, { owner: { status: 'ok', expiresAt: T0 + (warn + 0.5) * DAY } });
    const h = startGithubTokenChecks(d);
    await settle();
    assert.deepEqual(raised, [], 'not yet within the window');
    await clock.advanceAsync(TOKEN_EXPIRY_CHECK_MS);
    await settle();
    h.stop();
    assert.deepEqual(keys(raised), [['owner', 'github-token-expiry:owner']], 'within it after one day of the fake clock');
  });

  /** I4: deps with the REAL probe (gh() on the fake gh), and d.uid when given. */
  function realDeps(p: Paths, uid?: number) {
    const cfg = cfgOf();
    const raised: IssueSpec[] = [];
    return {
      raised,
      d: { paths: p, config: () => cfg, clock: new FakeClock(T0), issues: { raiseIssue: (i: IssueSpec) => { raised.push(structuredClone(i)); } },
        ...(uid !== undefined ? { uid } : {}) },
    };
  }
  function oneFileIssue(raised: IssueSpec[], rule: RegExp): void {
    assert.deepEqual(keys(raised), [['owner', 'github-file:owner']], 'exactly one engineer issue');
    const text = `${raised[0]!.title}\n${raised[0]!.text}`;
    assert.match(text, rule, 'names the refusal\'s reason');
    assert.ok(text.includes('fleet github-token set owner'), `the remedy is github-token set: ${text}`);
    assert.ok(!text.includes('fleet token set'), 'never `fleet token set` (it would overwrite owner.token)');
    assert.ok(!JSON.stringify(raised).includes(TOKEN), 'no token in the issue');
    assert.equal(calls().length, 0, 'no gh run');
  }

  it('I4, G561: a refused file (0644), real probe → one github-file:owner issue naming the 0600 rule; no gh', async () => {
    const p = world(['owner'], 0o644);
    scenario(ok(['Github-Authentication-Token-Expiration: 2030-03-02 00:00:00 UTC']));   // would raise expiry if sent
    const { d, raised } = realDeps(p);
    await checkGithubTokens(d);
    oneFileIssue(raised, /0600/);
  });

  it('I4: d.uid reaches the probe: a 0600 file owned by another uid than d.uid → github-file:owner (owner reason); control: our uid probes', async () => {
    const me = process.getuid!();
    const p = world(['owner']);
    scenario(ok([]));
    const control = realDeps(p, me);
    await checkGithubTokens(control.d);
    assert.deepEqual(control.raised, [], 'control: our own uid, no expiry → nothing');
    assert.equal(calls().length, 1, 'control: gh ran once');
    scenario(ok([]));
    const { d, raised } = realDeps(p, me + 1);
    await checkGithubTokens(d);
    oneFileIssue(raised, /not owned by fleetd/i);
  });

  it('G562 (I4\'s control): a probe that throws something other than a TokenFileError is logged; checkGithubTokens never rejects and the other account is still checked', async () => {
    const p = world(['owner', 'second']);
    const { d, raised } = deps(p, { second: { status: 'rejected' } });
    const throwing = { ...d, probe: async (pp: Paths, a: AccountName): Promise<GithubProbe> => {
      if (a === 'owner') throw new Error('boom');
      return d.probe(pp, a);
    } };
    await checkGithubTokens(throwing);
    assert.deepEqual(keys(raised), [['owner', 'github-token:second']]);
  });
});

// Owner's ruling, 2026-11-05: each accounts/<a>@<owner>.github is probed too, its issues keyed <a>@<owner>.
describe('per-org token files (owner, 2026-11-05)', () => {
  it('probes <a>.github and each <a>@<owner>.github; a rejected org token raises github-token:<a>@<owner> naming --owner', async () => {
    const p = world(['owner']);
    const f = path.join(p.configDir, 'accounts', 'owner@nvorbis.github');
    fs.writeFileSync(f, `${TOKEN}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(p.configDir, 'accounts', 'owner@Bad_Name.github'), `${TOKEN}\n`, { mode: 0o600 });
    const cfg = cfgOf();
    const raised: IssueSpec[] = [];
    const probed: string[] = [];
    const probe = async (_p: Paths, account: AccountName, o: { owner?: string } = {}): Promise<GithubProbe> => {
      probed.push(o.owner !== undefined ? `${account}@${o.owner}` : account);
      return o.owner !== undefined ? { account, owner: o.owner, status: 'rejected', http: 403 } : { account, status: 'ok' };
    };
    await checkGithubTokens({ paths: p, config: () => cfg, clock: new FakeClock(T0), issues: { raiseIssue: (i: IssueSpec) => { raised.push(structuredClone(i)); } }, probe });
    assert.deepEqual(probed, ['owner', 'owner@nvorbis'], 'a file whose owner part breaks the rule is not probed');
    assert.deepEqual(raised.map((i) => i.standalone_key), ['github-token:owner@nvorbis']);
    assert.match(raised[0]!.text, /fleet github-token set owner --owner nvorbis/);
  });
});
