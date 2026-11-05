// Sub-item 4k: an Anthropic account's down state (G439) and the token-expiry check (G440). The seam is
// src/anthropic/down.ts (4k's stub); wire.ts makes one AnthropicDowns, gives `report` to ClaudeBackend and haiku()
// as their `down`, `reason` to the scheduler as `anthropicDown` and to the socket's tokenStatus as `down`, and calls
// `up` when the API answers for an account (proposed: at each usage fact the meter records for it).
//
// Rules pinned here [sources]:
//   D1 api (G439, G436 "is_error after api_retry frames → outage, the account down api"): the n-th probe round's
//      api report holds launches for apiBackoffMs(n) = 1, 2, 4, 8, 16, then 30 min (capped); once it elapses state()
//      is undefined (the next launch is the probe); an api report after that doubles the wait; up(account) clears it
//      and resets the count, so the next report waits 1 min again.
//      3b, G469 (a), G498 (STEP-3-PLAN §3 3b, §6): one backoff step per probe round, not per report. An api report
//      while the account is already down for api (its `until` not yet reached) changes neither the step nor `until`
//      (N agents failing in one outage wait 1 min, not 2^N), whether or not state() was read in between; a report
//      at or after `until` (now >= until, as state() reads it) is the next round's (it steps). An api report while
//      down another way (rate, auth, config) is not a repeat: it replaces the state (D4) at the account's next step.
//   D2 rate (A-S2, G460): held until `until`; cleared at it. A later rate report replaces the time. `until` may be
//      Infinity (G460's "never open", G467's note): held in memory; its reason says "until a restart or a later
//      rate event" and no state or reason text carries "Infinity", "null" or "NaN"; a restart (a new
//      AnthropicDowns) forgets it.
//   D3 auth and config (G436, G432): held until the token file's mtime (tokenSetAt) differs from the one seen at
//      the report, whatever the clock; up() does not clear them. config raises the engineer's issue
//      standalone_key `anthropic-line:<account>`; auth raises the engineer's `token-auth:<account>` ("the token
//      needs renewing", G436), once per down state: a repeat report while already down the same way raises none.
//      ClaudeBackend's auth ending and the loop's refused token file (loop-anthropic.test.ts B2) both report auth.
//   D4 per account; each reason names its account and says why (the report's reason; a rate's clear time as an ISO
//      string); state().kind is the report's kind. A later report of another kind replaces the state.
//   E1 checkTokenExpiry (G440): for each configured account whose tokenStatus is expiring (mtime + 365 d within
//      policy.token_expiry_warn_days), the engineer's issue standalone_key `token-expiry:<account>`; none for a
//      fresh token or no token. startTokenExpiryChecks runs it at once, then every TOKEN_EXPIRY_CHECK_MS on the
//      clock, until stop().
//
// Proposed here (gaps): the issue keys token-auth and the engineer as auth's recipient (G436 says "the owner's
// issue"); the reason texts beyond the pins; `up` as the api probe's success signal.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  API_BACKOFF_MAX_MS, AnthropicDowns, TOKEN_EXPIRY_CHECK_MS, apiBackoffMs, checkTokenExpiry, startTokenExpiryChecks,
} from '../../src/anthropic/down.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { IssueSpec } from '../../src/templates/ports.ts';
import { FakeClock } from '../helpers/clock.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { FAKE_TOKEN } from '../helpers/fake-claude.ts';
import { removeTree, tmpDir } from '../helpers/tmp.ts';

const T0 = Date.UTC(2026, 10, 4, 12, 0, 0);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function cfgOf(): FleetConfig {
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, [], 'harness: the basic config loads');
  return cfg;
}

function downs() {
  const clock = new FakeClock(T0);
  const issues: IssueSpec[] = [];
  const setAt = new Map<string, number>([['owner', T0 - DAY], ['second', T0 - DAY]]);
  const cfg = cfgOf();
  const d = new AnthropicDowns({
    clock, config: () => cfg, issues: { raiseIssue: (i) => { issues.push(structuredClone(i)); } },
    tokenSetAt: (a) => setAt.get(a),
  });
  return { d, clock, issues, setAt };
}

const noBadWords = (s: string | undefined): void => {
  assert.ok(s !== undefined && s.length > 0, 'a reason');
  assert.doesNotMatch(s, /Infinity|\bnull\b|NaN|undefined/);
};

describe('D1: api backoff and the probe', () => {
  it('apiBackoffMs: 1, 2, 4, 8, 16, then 30 min', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 20].map(apiBackoffMs), [1, 2, 4, 8, 16, 30, 30, 30].map((m) => m * MIN));
    assert.equal(API_BACKOFF_MAX_MS, 30 * MIN);
  });

  it('an api down holds launches for its backoff; then the probe may go; a second down waits twice as long', () => {
    const { d, clock } = downs();
    assert.equal(d.state('owner'), undefined, 'up by default');
    d.report('owner', { kind: 'api', reason: 'the Anthropic API could not be reached' });
    const s = d.state('owner');
    assert.equal(s?.kind, 'api');
    assert.equal(s?.until, T0 + MIN);
    assert.match(d.reason('owner') ?? '', /owner/);
    assert.match(d.reason('owner') ?? '', /could not be reached/);
    clock.advance(MIN - 1);
    assert.notEqual(d.state('owner'), undefined);
    clock.advance(1);
    assert.equal(d.state('owner'), undefined, 'the probe is due');
    assert.equal(d.reason('owner'), undefined);
    d.report('owner', { kind: 'api', reason: 'the Anthropic API could not be reached' });
    assert.equal(d.state('owner')?.until, clock.now() + 2 * MIN, 'the second consecutive down: 2 min');
  });

  it('up() clears an api down and resets the backoff', () => {
    const { d, clock } = downs();
    for (let i = 0; i < 4; i++) {   // four probe rounds: each report after the previous wait elapsed
      clock.advance(30 * MIN);
      d.report('owner', { kind: 'api', reason: 'down' });
    }
    assert.equal(d.state('owner')?.until, clock.now() + 8 * MIN);
    d.up('owner');
    assert.equal(d.state('owner'), undefined);
    d.report('owner', { kind: 'api', reason: 'down' });
    assert.equal(d.state('owner')?.until, clock.now() + MIN, 'back to 1 min');
  });
});

describe('D1: one backoff step per probe round (3b, G469 (a), G498)', () => {
  it('many api reports in one outage: one step, and the probe time does not move', () => {
    const { d, clock } = downs();
    d.report('owner', { kind: 'api', reason: 'the Anthropic API could not be reached' });
    for (let i = 0; i < 5; i++) {   // five more agents fail in the same outage, some seconds apart
      clock.advance(5_000);
      d.report('owner', { kind: 'api', reason: 'the Anthropic API could not be reached' });
      assert.equal(d.state('owner')?.until, T0 + MIN, `report ${i + 2}: still the first round's probe time`);
    }
    clock.advance(T0 + MIN - clock.now());
    assert.equal(d.state('owner'), undefined, 'the probe is due at the first round\'s time');
    d.report('owner', { kind: 'api', reason: 'the probe failed' });
    assert.equal(d.state('owner')?.until, clock.now() + 2 * MIN, 'the second round waits 2 min, not 2^6');
  });

  it('repeat reports with no state() read in between do not step either', () => {
    const { d, clock } = downs();
    for (let i = 0; i < 4; i++) d.report('owner', { kind: 'api', reason: 'down' });
    clock.advance(MIN);   // the probe is due; nothing read state() since the first report
    d.report('owner', { kind: 'api', reason: 'the probe failed' });
    assert.equal(d.state('owner')?.until, clock.now() + 2 * MIN, 'a report after the wait elapsed is round 2');
    d.report('owner', { kind: 'api', reason: 'down' });
    assert.equal(d.state('owner')?.until, clock.now() + 2 * MIN, 'and a repeat in round 2 does not step');
  });

  it('an api report while down for rate is not a repeat: it replaces the state', () => {
    const { d } = downs();
    d.report('owner', { kind: 'rate', until: T0 + 90 * MIN });
    d.report('owner', { kind: 'api', reason: 'down' });
    assert.equal(d.state('owner')?.kind, 'api');
    assert.equal(d.state('owner')?.until, T0 + MIN);
  });
});

describe('D2: rate', () => {
  it('held until its time, then cleared; a later report replaces the time', () => {
    const { d, clock } = downs();
    const until = T0 + 90 * MIN;
    d.report('owner', { kind: 'rate', until });
    assert.equal(d.state('owner')?.kind, 'rate');
    assert.equal(d.state('owner')?.until, until);
    assert.ok((d.reason('owner') ?? '').includes(new Date(until).toISOString()), d.reason('owner'));
    noBadWords(d.reason('owner'));
    d.report('owner', { kind: 'rate', until: T0 + 30 * MIN });
    assert.equal(d.state('owner')?.until, T0 + 30 * MIN);
    clock.advance(30 * MIN);
    assert.equal(d.state('owner'), undefined, 'cleared at its time');
  });

  it('an Infinity until is held, never shown as Infinity or null, cleared by a later rate event or a restart', () => {
    const { d, clock } = downs();
    d.report('owner', { kind: 'rate', until: Infinity });
    clock.advance(365 * DAY);
    const s = d.state('owner');
    assert.equal(s?.kind, 'rate');
    noBadWords(d.reason('owner'));
    assert.match(d.reason('owner') ?? '', /until a restart or a later rate event/);
    assert.doesNotMatch(JSON.stringify({ reason: d.reason('owner') }), /null|Infinity/, 'what reaches the wire is text');
    d.report('owner', { kind: 'rate', until: clock.now() + MIN });
    assert.equal(d.state('owner')?.until, clock.now() + MIN, 'a later event replaces it');
    d.report('owner', { kind: 'rate', until: Infinity });
    const restarted = new AnthropicDowns({ clock, config: cfgOf, issues: { raiseIssue: () => {} }, tokenSetAt: () => T0 - DAY });
    assert.notEqual(d.state('owner'), undefined, 'harness: the first instance still holds it');
    assert.equal(restarted.state('owner'), undefined, 'a new AnthropicDowns over the same clock (a restart) holds nothing');
  });
});

describe('D3: auth and config', () => {
  for (const kind of ['auth', 'config'] as const) {
    it(`${kind}: held whatever the clock until the token file changes; up() does not clear it`, () => {
      const { d, clock, setAt } = downs();
      d.report('owner', { kind, reason: kind === 'auth' ? 'the API refused the token' : 'initialize: hooks_applied is not true' });
      clock.advance(7 * DAY);
      d.up('owner');
      assert.equal(d.state('owner')?.kind, kind);
      const reason = d.reason('owner') ?? '';
      assert.match(reason, /owner/);
      assert.match(reason, kind === 'auth' ? /the API refused the token/ : /initialize: hooks_applied is not true/);
      setAt.set('owner', clock.now());   // `fleet token set owner` again
      assert.equal(d.state('owner'), undefined, 'cleared by the token file\'s change');
    });
  }

  it('config raises the engineer\'s anthropic-line issue; auth the engineer\'s token-auth issue', () => {
    const { d, issues } = downs();
    d.report('second', { kind: 'config', reason: 'initialize: tokenSource is ANTHROPIC_API_KEY' });
    d.report('second', { kind: 'auth', reason: 'the API refused the token' });
    assert.deepEqual(issues.map((i) => [i.account, i.standalone_key]),
      [['owner', 'anthropic-line:second'], ['owner', 'token-auth:second']]);
    for (const i of issues) assert.ok(!JSON.stringify(i).includes(FAKE_TOKEN));
  });
});

describe('D3: one issue per down state', () => {
  it('a second report while already down the same way raises no second issue; a new down after a clear does', () => {
    const { d, issues, setAt, clock } = downs();
    d.report('owner', { kind: 'auth', reason: 'the token file for account owner is empty; run `fleet token set owner`' });
    d.report('owner', { kind: 'auth', reason: 'the token file for account owner is empty; run `fleet token set owner`' });
    assert.equal(issues.filter((i) => i.standalone_key === 'token-auth:owner').length, 1, 'once per down state');
    setAt.set('owner', clock.now());
    assert.equal(d.state('owner'), undefined, 'harness: cleared by the token file\'s change');
    d.report('owner', { kind: 'auth', reason: 'the API refused the token' });
    assert.equal(issues.filter((i) => i.standalone_key === 'token-auth:owner').length, 2, 'a new down state raises again');
  });
});

describe('D4: per account; the latest report rules', () => {
  it('another account is unaffected; a later report of another kind replaces the state', () => {
    const { d } = downs();
    d.report('owner', { kind: 'api', reason: 'unreachable' });
    assert.equal(d.state('second'), undefined);
    d.report('owner', { kind: 'auth', reason: 'the API refused the token' });
    assert.equal(d.state('owner')?.kind, 'auth');
  });
});

describe('E1: the token-expiry check', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const x of dirs.splice(0)) removeTree(x); });

  function configDir(tokens: Record<string, number | undefined>): string {
    const dir = tmpDir('fleetd-4k-expiry-');
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    for (const [a, mtime] of Object.entries(tokens)) {
      if (mtime === undefined) continue;
      const f = path.join(dir, 'accounts', `${a}.token`);
      fs.writeFileSync(f, `${FAKE_TOKEN}\n`, { mode: 0o600 });
      fs.utimesSync(f, mtime / 1000, mtime / 1000);
    }
    return dir;
  }

  it('an expiring token raises the engineer\'s token-expiry issue; a fresh one or none raises nothing', () => {
    const cfg = cfgOf();
    const warn = cfg.policy.token_expiry_warn_days;
    const dir = configDir({ owner: T0 - (365 - warn + 5) * DAY, second: T0 - 10 * DAY });
    const issues: IssueSpec[] = [];
    checkTokenExpiry({ paths: { configDir: dir }, config: () => cfg, clock: new FakeClock(T0), issues: { raiseIssue: (i) => { issues.push(i); } } });
    assert.deepEqual(issues.map((i) => [i.account, i.standalone_key]), [['owner', 'token-expiry:owner']]);
    assert.ok(!JSON.stringify(issues).includes(FAKE_TOKEN));
    const none: IssueSpec[] = [];
    checkTokenExpiry({ paths: { configDir: configDir({}) }, config: () => cfg, clock: new FakeClock(T0), issues: { raiseIssue: (i) => { none.push(i); } } });
    assert.deepEqual(none, []);
  });

  it('startTokenExpiryChecks: at once, then daily, until stop()', () => {
    const cfg = cfgOf();
    const warn = cfg.policy.token_expiry_warn_days;
    // Fresh at T0, expiring after one more day.
    const dir = configDir({ second: T0 - (365 - warn - 1) * DAY - MIN });
    const clock = new FakeClock(T0);
    const issues: IssueSpec[] = [];
    const h = startTokenExpiryChecks({ paths: { configDir: dir }, config: () => cfg, clock, issues: { raiseIssue: (i) => { issues.push(i); } } });
    assert.equal(issues.length, 0, 'checked at once: not expiring yet');
    clock.advance(TOKEN_EXPIRY_CHECK_MS);
    assert.deepEqual(issues.map((i) => i.standalone_key), ['token-expiry:second'], 'the daily check found it');
    h.stop();
    clock.advance(3 * TOKEN_EXPIRY_CHECK_MS);
    assert.equal(issues.length, 1, 'no check after stop()');
    assert.equal(clock.pending, 0, 'its timer cleared');
  });
});
