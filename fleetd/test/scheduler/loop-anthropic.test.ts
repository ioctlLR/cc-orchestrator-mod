// Sub-item 4k: the scheduler's Anthropic launches (STEP-2-PLAN §1 "Anthropic seams", §3 Item 4 → 4k bullet 2; DESIGN
// §5 Anthropic, levers 1–4, Endpoint outage; §11a; G54, G438, G439, G440, G460). Replaces loop-control.test.ts's
// G54 cases (ANTHROPIC_NOT_BUILT is deleted). Rig: loop-rig.ts (FakeClaudeBackend, FakeMeter, rig.downs).
//
// Seam (4k's; typed stubs in src/scheduler/loop.ts):
//   SchedulerDeps gains
//     claude?: AgentBackend & { hasToken(account: AccountName): boolean };   // wire.ts: the ClaudeBackend
//     meter?: { canStart(account): { ok: true } | { ok: false; reason: string; until?: number } };   // 4g's meter
//     anthropicDown?: (account: AccountName) => string | undefined;          // wire.ts: AnthropicDowns.reason
//     reportDown?: (account: AccountName, why: AnthropicDown) => void;       // wire.ts: AnthropicDowns.report
//   ANTHROPIC_NOT_BUILT is no longer exported.
//
// Rules pinned here [sources]:
//   B1 An Anthropic-typed ready task (an agent type with `model`, or a judge-performed task as config's type
//      `judge`), account = its pipeline's, not while stopped, outside the planner (never in `ready`):
//      (a) claude given and claude.hasToken(account): anthropicDown(account) defined → that string is its
//          state_reason, nothing claimed; else meter.canStart(account): a refusal's `reason` is its state_reason,
//          nothing claimed; ok → claim → attempts row { endpoint 'anthropic', model: the type's, account } →
//          started → launchSpec → claude.launch. This holds under --dev too: a token wins over ScriptedBackend.
//      (b) else under --dev with a ScriptedBackend: scripted.launch, as 8b's A rule (canStart never asked).
//      (c) else ready with state_reason "no Anthropic token for account <a>: run `fleet token set <a>`", no row,
//          no launch [G440, G54's message gone].
//      canStart is asked only for a launch it would start (once per launch, G460: its ok counts a start): never
//      for a task with no token, an account down, or while stopped.
//   B2 A launch rejected with ClaudeLaunchError 'no-token' or 'token-file' is an outage: no attempt used, the task
//      requeued (its attempts row left running) [G440: "no launch", not the worker's fault]. 'no-token' (the file
//      went between hasToken and the read): the next tick's hasToken is false, so the no-token reason. 'token-file'
//      (present to hasToken, which checks link, type, owner and mode, but refused by readToken: empty, malformed):
//      reportDown(account, { kind: 'auth', reason: <the error's message, which names `fleet token set`> }), so the
//      account is down auth-style (cleared when the token file's mtime changes, down.test.ts D3; the engineer gets
//      token-auth:<account>) and later ticks show that reason with no relaunch (orchestrator's ruling, 4k test
//      review). Any other rejection stays 8b's attempt-failed harness.
//   B3 D-P19(3) (owner 2026-11-11, overturning G383's pause rule): pause holds a running Claude handle (keepLease
//      false) and launches no Anthropic task; resume releases it; /fleet stop stops it with a model handoff (it needs no
//      GPU to write one, G444) and counts it.
//   B4 G460's follow-up: a canStart refusal with no `until` (a server window at the cap with no resetsAt) raises
//      the engineer's issue standalone_key `anthropic-cap:<account>` once, not at every tick; a refusal with an
//      `until` raises none (it clears by itself); the issue is resolved once canStart says ok again.
//   B6 3a, G470 Gap A (STEP-3-PLAN §3 3a bullet 1; §6 G501; G54): under --dev, a task whose type has
//      <paths.configDir>/scripted/<type name>.json listing its node (an own key of the top-level object, the file's
//      format as src/backends/scripted.ts reads it) goes to ScriptedBackend before every token-path check: no
//      claude.launch, canStart not asked, the account's down state not consulted; the attempts row is still
//      { endpoint 'anthropic', model: the type's }. The file is read at the launch decision (not cached at start).
//      (a) a file that does not list the node, or no file, leaves B1 as it was (a token → ClaudeBackend), per
//          type and per node, so one tick can script `facts` and run the judge on a token (G501's case);
//      (b) without --dev the file is ignored (the loop holds no ScriptedBackend then);
//      (c) not while stopped (B1's rule for the scripted path, unchanged).
//      (d) G511 (ruled by the orchestrator 2026-11-05): a file that is present (anything but ENOENT: unreadable,
//          a directory, or not valid JSON) counts as listing every node, so the task goes
//          to ScriptedBackend, whose launch rejects naming the file (attempt-failed 'harness'); a typo never
//          silently spends tokens on a real model.
//      This replaces B1(a)'s "under --dev a token wins over ScriptedBackend", which still holds when no file lists
//      the node (its test is kept, and has no file).
//   B7 3b, G469 (b) (STEP-3-PLAN §3 3b): the loop's tests that 4k left out; both rules are built (loop.ts header),
//      so these pass today and pin them.
//      (a) a token file present but refused by 4f's file checks (hasToken false, tokenRefused(account) defined:
//          link, type, owner, mode) waits ready with tokenRefused's string as its state_reason, no attempts row,
//          canStart not asked; not ScriptedBackend even under --dev with one ("a present file fleetd will not use:
//          fixed by the person, never scripted"); the no-token reason is not shown for it.
//      (b) a canStart refusal with no `until` for an account with no `anthropic` config raises no
//          `anthropic-cap:<account>` issue (the meter refuses it fail-closed: a config fix, not a cap; G460's
//          follow-up as built); the task still waits with the refusal as its reason. B4 is the control.
//   B8 3b, G469 (c), G499 (STEP-3-PLAN §6): each tick, an open engineer issue `anthropic-mcp:<type>` whose type no
//      longer declares `mcp` (absent or empty) or no longer exists is resolved, whether or not a task of the type is
//      ready (the scan is of open issues, not of the launch path); one whose type still declares `mcp` stays open;
//      a task of the type then launches. Other open issues are untouched.
//
// Proposed here (gaps): the issue key in B4 and the engineer as its recipient; B2's kind 'auth' for a refused file.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ClaudeLaunchError, mcpRefusal } from '../../src/anthropic/backend.ts';
import * as loopModule from '../../src/scheduler/loop.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { JUDGE_ONLY, closeRigs, direct, model, IMPLEMENT, pipelineOf, runningRow, setup, task, tick, typeOf, type Rig } from './loop-rig.ts';

afterEach(closeRigs);

const noToken = (a: string): string => `no Anthropic token for account ${a}: run \`fleet token set ${a}\``;
const last = <T>(xs: T[]): T => { const x = xs.at(-1); assert.ok(x !== undefined, 'non-empty'); return x; };

function assertWaiting(r: Rig, t: number, reason: string): void {
  assert.equal(task(r, t).state, 'ready');
  assert.equal(task(r, t).state_reason, reason);
  assert.equal(r.store.attempts.byTask(t).length, 0, 'no attempts row');
}

describe('B1: which backend runs an Anthropic-typed task', () => {
  it('ANTHROPIC_NOT_BUILT is gone', () => {
    assert.equal(Object.hasOwn(loopModule, 'ANTHROPIC_NOT_BUILT'), false);
  });

  it('(a) a token: ClaudeBackend after canStart; the anthropic endpoint, the type\'s model, started first', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    const judge = pipelineOf(r, JUDGE_ONLY.name);
    await tick(r);
    const c = r.claude!;
    assert.deepEqual(c.specs.map((s) => s.task.id).sort((a, b) => a - b), [fg, judge].sort((a, b) => a - b));
    assert.deepEqual(c.stateAtLaunch, ['running', 'running']);
    assert.equal(r.esa.specs.length, 0);
    for (const [t, type] of [[fg, 'fact-gatherer'], [judge, 'judge']] as const) {
      const a = runningRow(r, t);
      assert.deepEqual([a.endpoint, a.model, a.account, a.n], ['anthropic', 'opus', 'owner', 1]);
      const spec = c.specs.find((s) => s.task.id === t)!;
      assert.deepEqual(spec.type, typeOf(r, type));
      assert.equal(spec.account, 'owner');
      assert.equal(spec.attemptId, a.id);
    }
    assert.deepEqual(r.meter.calls, ['owner', 'owner'], 'canStart once per launch');
    assert.deepEqual(last(r.inputs).ready, [], 'never in the planner\'s input');
  });

  it('(a) under --dev a token wins over ScriptedBackend', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: ['owner'] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assert.deepEqual(r.claude!.specs.map((s) => s.task.id), [fg]);
    assert.equal(r.scripted!.specs.length, 0);
  });

  it('(b) no token under --dev: ScriptedBackend, and canStart is not asked', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: [] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg]);
    assert.equal(r.claude!.specs.length, 0);
    assert.deepEqual(r.meter.calls, []);
    assert.equal(runningRow(r, fg).endpoint, 'anthropic');
  });

  it('(c) no token and no --dev: ready with the reason naming `fleet token set <account>`, per account', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    await r.s.start();
    const mine = direct(r, 'fact-gatherer');
    const hers = direct(r, 'fact-gatherer', { account: 'second' });
    await tick(r);
    await tick(r);
    assert.equal(task(r, mine).state, 'running', 'the account with a token runs');
    assertWaiting(r, hers, noToken('second'));
    assert.deepEqual(r.claude!.specs.map((s) => s.task.id), [mine]);
    assert.deepEqual(r.meter.calls, ['owner'], 'never asked for an account with no token');
    assert.deepEqual(last(r.inputs).ready, []);
  });

  for (const o of [{ dev: false, scripted: false }, { dev: true, scripted: false }, { dev: false, scripted: true }]) {
    it(`(c) with no ClaudeBackend given at all (dev ${o.dev}, scripted backend ${o.scripted}): the no-token reason`, async () => {
      const r = setup(o);
      await r.s.start();
      const fg = direct(r, 'fact-gatherer');
      const judge = pipelineOf(r, JUDGE_ONLY.name);
      await tick(r);
      for (const t of [fg, judge]) assertWaiting(r, t, noToken('owner'));
      assert.equal(r.esa.specs.length + (r.scripted?.specs.length ?? 0), 0);
    });
  }

  it('the token is asked at each tick: a token set later launches the waiting task', async () => {
    const r = setup({ claude: { tokens: [] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assertWaiting(r, fg, noToken('owner'));
    r.claude!.tokens.add('owner');
    await tick(r);
    assert.equal(task(r, fg).state, 'running');
    assert.deepEqual(r.claude!.specs.map((s) => s.task.id), [fg]);
  });

  it('(a) canStart refused: its reason is the state_reason and nothing is claimed; an ok later launches', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    const why = 'Anthropic account owner: slower starts (u 0.85); the next start at 12:05';
    r.meter.answer = () => ({ ok: false, reason: why, until: r.clock.now() + 60_000 });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assertWaiting(r, fg, why);
    assert.equal(r.claude!.specs.length, 0);
    assert.equal(r.meter.calls.length, 1, 'asked once this tick');
    r.meter.answer = () => ({ ok: true });
    await tick(r);
    assert.equal(task(r, fg).state, 'running');
    assert.equal(r.meter.calls.length, 2);
    assert.equal(r.store.issues.open('owner').filter((i) => i.standalone_key === 'anthropic-cap:owner').length, 0,
      'a refusal with an until raises no cap issue (B4)');
  });

  it('(a) an account down (G439): its reason, nothing claimed, canStart not asked; launches once it clears', async () => {
    const r = setup({ claude: { tokens: ['owner', 'second'] } });
    const why = 'Anthropic account owner is down: the Anthropic API could not be reached (the next probe at 12:01)';
    r.downs.set('owner', why);
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    const hers = direct(r, 'fact-gatherer', { account: 'second' });
    await tick(r);
    assertWaiting(r, fg, why);
    assert.equal(task(r, hers).state, 'running', 'down is per account');
    assert.deepEqual(r.meter.calls, ['second']);
    r.downs.delete('owner');
    await tick(r);
    assert.equal(task(r, fg).state, 'running');
    assert.deepEqual(r.meter.calls, ['second', 'owner']);
  });

  it('a down account with no token shows the no-token reason (the token is the first thing to fix)', async () => {
    const r = setup({ claude: { tokens: [] } });
    r.downs.set('owner', 'Anthropic account owner is down: the token was refused');
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assertWaiting(r, fg, noToken('owner'));
  });

  it('not while stopped: nothing launched and canStart not asked; resume launches', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    await r.s.start();
    r.s.stop();
    await r.s.idle();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assert.equal(task(r, fg).state, 'ready');
    assert.equal(r.claude!.specs.length, 0);
    assert.deepEqual(r.meter.calls, []);
    r.s.resume();
    await tick(r);
    assert.equal(task(r, fg).state, 'running');
  });
});

describe('B2: a launch rejected for its token', () => {
  it('\'no-token\' (the file went away after hasToken): an outage, then the no-token reason, no relaunch', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    r.claude!.fail = new ClaudeLaunchError('no-token', 'owner', noToken('owner'));
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assert.equal(r.claude!.specs.filter((x) => x.task.id === fg).length, 1, 'harness: the launch reached the ClaudeBackend');
    r.claude!.tokens.delete('owner');   // the file is gone, so hasToken now says so
    await tick(r);
    await tick(r);
    const t = task(r, fg);
    assert.equal(t.failed_attempts, 0, 'no attempt used');
    assert.equal(t.state, 'ready');
    assert.equal(t.state_reason, noToken('owner'));
    assert.equal(r.claude!.specs.length, 1, 'no relaunch');
    assert.equal(r.store.attempts.byTask(fg).length, 1, 'one attempts row, still running for the replacement');
    assert.equal(r.store.attempts.byTask(fg)[0]!.state, 'running');
  });

  it('\'token-file\' (a present but refused file): an outage that puts the account down auth-style with the error\'s message; no relaunch', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    const msg = 'the token file for account owner does not hold a token in the form `fleet token set` writes; run `fleet token set owner`';
    r.claude!.fail = new ClaudeLaunchError('token-file', 'owner', msg);
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assert.equal(r.claude!.specs.length, 1, 'harness: the launch reached the ClaudeBackend');
    assert.deepEqual(r.reported, [{ account: 'owner', why: { kind: 'auth', reason: msg } }], 'reportDown, auth-style, with the message');
    await tick(r);
    await tick(r);
    const t = task(r, fg);
    assert.equal(t.failed_attempts, 0, 'no attempt used');
    assert.equal(t.state, 'ready');
    assert.ok((t.state_reason ?? '').includes(msg), `the reason carries the message (it names fleet token set): ${t.state_reason}`);
    assert.equal(r.claude!.specs.length, 1, 'no relaunch on later ticks (hasToken still says present)');
    assert.equal(r.store.attempts.byTask(fg).length, 1);
    assert.equal(r.reported.length, 1, 'reported once');
  });

  it('any other rejection is attempt-failed harness (8b\'s rule, unchanged)', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    r.claude!.fail = new ClaudeLaunchError('line', 'owner', 'the Anthropic line could not be built');
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assert.equal(task(r, fg).failed_attempts, 1);
    assert.match(r.store.attempts.byTask(fg)[0]!.error ?? '', /could not be built/, 'the launch error is kept for fleet_result');
  });
});

describe('B3: pause and stop reach Claude agents (D-P19(3))', () => {
  it('pause holds a running Claude agent and launches no new one; resume releases and launches', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    r.monitor.models(model(IMPLEMENT));
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    const h = r.claude!.handle(runningRow(r, fg).id);
    r.s.pause();
    const later = direct(r, 'fact-gatherer');
    await tick(r);
    assert.deepEqual(h.calls, ['hold:false'], 'held for the pause');
    assert.equal(task(r, later).state, 'ready', 'no Anthropic launch under a pause');
    await tick(r);
    assert.equal(h.count('hold'), 1, 'held once');
    r.s.resume();
    await tick(r);
    assert.deepEqual(h.calls, ['hold:false', 'release']);
    assert.equal(task(r, later).state, 'running', 'launched after resume');
  });

  it('/fleet stop stops a Claude agent with a model handoff and counts it', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    r.monitor.models(model(IMPLEMENT));
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assert.equal(r.s.stop(), 1);
    await r.s.idle();
    const h = r.claude!.handle(runningRow(r, fg).id);
    assert.deepEqual(h.calls, ['stop:model']);
  });
});

describe('B4: a hard cap with no clear time (G460)', () => {
  it('raises the engineer\'s anthropic-cap issue once, not at every tick', async () => {
    const r = setup({ claude: { tokens: ['second'] } });
    const why = 'Anthropic account second is at its hard cap (a server window at 1.0 with no reset time)';
    r.meter.answer = () => ({ ok: false, reason: why });
    await r.s.start();
    const hers = direct(r, 'fact-gatherer', { account: 'second' });
    await tick(r);
    await tick(r);
    await tick(r);
    assertWaiting(r, hers, why);
    const issues = r.store.issues.open('owner').filter((i) => i.standalone_key === 'anthropic-cap:second');
    assert.equal(issues.length, 1, 'one issue on the engineer\'s account');
    const events = r.store.db.prepare('SELECT COUNT(*) AS n FROM issue_events WHERE issue = ?').get(issues[0]!.id) as { n: number };
    assert.equal(Number(events.n), 1, 'raised once, not once per tick');
    r.meter.answer = () => ({ ok: true });
    await tick(r);
    assert.equal(task(r, hers).state, 'running');
    assert.equal(r.store.issues.open('owner').filter((i) => i.standalone_key === 'anthropic-cap:second').length, 0,
      'resolved once the cap cleared');
  });
});

describe('B5: a type declaring MCP servers (G457, 4k implementation review)', () => {
  it('waits ready with G457\'s reason before the down state, canStart and the claim; one engineer issue; no relaunch', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    r.cfg.agents.get('fact-gatherer')!.mcp = ['search:query'];   // this rig's own loaded config
    r.downs.set('owner', 'Anthropic account owner is down: unreachable');   // ranked after the MCP check
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    await tick(r);
    await tick(r);
    assertWaiting(r, fg, mcpRefusal('fact-gatherer'));
    assert.equal(task(r, fg).failed_attempts, 0, 'no attempt used');
    assert.equal(r.claude!.specs.length, 0, 'never launched');
    assert.deepEqual(r.meter.calls, [], 'canStart not asked');
    const issues = r.store.issues.open('owner').filter((i) => i.standalone_key === 'anthropic-mcp:fact-gatherer');
    assert.equal(issues.length, 1, 'one issue on the engineer');
    const events = r.store.db.prepare('SELECT COUNT(*) AS n FROM issue_events WHERE issue = ?').get(issues[0]!.id) as { n: number };
    assert.equal(Number(events.n), 1, 'raised once, not once per tick');
  });
});

describe('B6: under --dev a scripted file wins over a token (3a, G470 Gap A, G501)', () => {
  /** Points the rig's config dir at a fresh temp dir and writes scripted/<type>.json there (raw text if a string). */
  function script(r: Rig, files: Record<string, Record<string, unknown> | string>): void {
    const dir = tmpDir('fleetd-3a-config-');
    r.paths.configDir = dir;   // the Scheduler holds this same object
    fs.mkdirSync(path.join(dir, 'scripted'));
    for (const [type, doc] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, 'scripted', `${type}.json`), typeof doc === 'string' ? doc : JSON.stringify(doc));
    }
  }
  const answer = [{ handoff: { outcome: 'done', summary: 'scripted facts' } }];

  it('a file listing the node: ScriptedBackend, though the account has a token; no canStart, down not consulted', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: ['owner'] } });
    r.downs.set('owner', 'Anthropic account owner is down: unreachable');   // would hold a token launch (B1)
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    script(r, { 'fact-gatherer': { [task(r, fg).node]: answer } });
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg]);
    assert.equal(r.claude!.specs.length, 0, 'no Claude launch');
    assert.deepEqual(r.meter.calls, [], 'canStart not asked');
    const a = runningRow(r, fg);
    assert.deepEqual([a.endpoint, a.model], ['anthropic', 'opus']);
  });

  it('(a) per type and node: facts scripted, the judge on its token, in one tick (G501)', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: ['owner'] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    const judge = pipelineOf(r, JUDGE_ONLY.name);
    script(r, { 'fact-gatherer': { [task(r, fg).node]: answer } });   // no judge.json
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg]);
    assert.deepEqual(r.claude!.specs.map((s) => s.task.id), [judge]);
    assert.deepEqual(r.meter.calls, ['owner'], 'canStart for the Claude launch only');
  });

  it('(a) a file for the type that does not list the node: the token path', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: ['owner'] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    script(r, { 'fact-gatherer': { [`not-${task(r, fg).node}`]: answer } });
    await tick(r);
    assert.deepEqual(r.claude!.specs.map((s) => s.task.id), [fg]);
    assert.equal(r.scripted!.specs.length, 0);
  });

  it('(a) the file is read at the launch decision: written after start, it still wins', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: ['owner'] } });
    script(r, {});
    await r.s.start();
    await tick(r);
    const fg = direct(r, 'fact-gatherer');
    fs.writeFileSync(path.join(r.paths.configDir, 'scripted', 'fact-gatherer.json'), JSON.stringify({ [task(r, fg).node]: answer }));
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg]);
    assert.equal(r.claude!.specs.length, 0);
  });

  it('(b) without --dev the file is ignored: the token path', async () => {
    const r = setup({ dev: false, scripted: true, claude: { tokens: ['owner'] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    script(r, { 'fact-gatherer': { [task(r, fg).node]: answer } });
    await tick(r);
    assert.deepEqual(r.claude!.specs.map((s) => s.task.id), [fg]);
    assert.equal(r.scripted!.specs.length, 0);
  });

  it('(c) not while stopped; resume launches it scripted', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: ['owner'] } });
    await r.s.start();
    r.s.stop();
    await r.s.idle();
    const fg = direct(r, 'fact-gatherer');
    script(r, { 'fact-gatherer': { [task(r, fg).node]: answer } });
    await tick(r);
    assert.equal(task(r, fg).state, 'ready');
    assert.equal(r.scripted!.specs.length + r.claude!.specs.length, 0);
    r.s.resume();
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg]);
  });

  it('(d) G511: a file that is not JSON goes to ScriptedBackend (it fails there, naming the file), never to the token', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: ['owner'] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    script(r, { 'fact-gatherer': '{ "facts": [ oops' });
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg]);
    assert.equal(r.claude!.specs.length, 0);
    assert.deepEqual(r.meter.calls, []);
  });

  it('(d) G511: a scripted path that exists but cannot be read (a directory) also goes to ScriptedBackend', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: ['owner'] } });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    script(r, {});
    fs.mkdirSync(path.join(r.paths.configDir, 'scripted', 'fact-gatherer.json'));
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg]);
    assert.equal(r.claude!.specs.length, 0);
  });
});

describe('B7: the token and cap rules 4k left untested (3b, G469 (b))', () => {
  const why = 'the token file for owner is refused (mode 644, not 600): fix it or run `fleet token set owner`';

  it('(a) a present but refused token file: its reason, no attempt, no canStart, no ScriptedBackend under --dev', async () => {
    const r = setup({ dev: true, scripted: true, claude: { tokens: [] } });
    r.refused.set('owner', why);
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    await tick(r);
    assertWaiting(r, fg, why);
    assert.equal(r.scripted!.specs.length, 0, 'never scripted (B1(b) would script it with no refusal)');
    assert.equal(r.claude!.specs.length, 0);
    assert.deepEqual(r.meter.calls, []);
    r.refused.delete('owner');   // control: the same rig with the file fixed (still no token) goes to ScriptedBackend
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg]);
  });

  it('(a) without --dev: the refusal, not the no-token reason', async () => {
    const r = setup({ claude: { tokens: [] } });
    r.refused.set('owner', why);
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    assertWaiting(r, fg, why);
  });

  it('(b) a hard cap with no clear time on an account with no anthropic config raises no cap issue', async () => {
    const r = setup({ claude: { tokens: ['second'] } });
    assert.notEqual(r.cfg.accounts.get('second')!.anthropic, undefined, 'harness: configured by the fixture');
    delete (r.cfg.accounts.get('second') as { anthropic?: unknown }).anthropic;
    const refusal = 'Anthropic account second has no anthropic config';
    r.meter.answer = () => ({ ok: false, reason: refusal });   // no until: B4 would raise the cap issue
    await r.s.start();
    const hers = direct(r, 'fact-gatherer', { account: 'second' });
    await tick(r);
    await tick(r);
    assertWaiting(r, hers, refusal);
    assert.deepEqual(r.store.issues.open('owner').filter((i) => i.standalone_key === 'anthropic-cap:second'), []);
  });
});

describe('B8: the anthropic-mcp issue resolves itself (3b, G469 (c), G499)', () => {
  const mcpKey = (type: string): string => `anthropic-mcp:${type}`;
  const openKeys = (r: Rig): string[] => r.store.issues.open('owner').map((i) => i.standalone_key ?? '').sort();
  const seed = (r: Rig, key: string): void => {
    r.store.issues.raise({ account: 'owner', kind: key.split(':')[0]!, standalone_key: key, title: key, text: key });
  };

  it('the type drops mcp: the next tick resolves the issue and its waiting task launches', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    const fgType = r.cfg.agents.get('fact-gatherer')!;
    fgType.mcp = ['search:query'];
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    await tick(r);
    await tick(r);
    assert.deepEqual(openKeys(r).filter((k) => k.startsWith('anthropic-mcp:')), [mcpKey('fact-gatherer')], 'harness: B5 raised it');
    delete (fgType as { mcp?: unknown }).mcp;
    await tick(r);
    assert.deepEqual(openKeys(r).filter((k) => k.startsWith('anthropic-mcp:')), [], 'resolved');
    assert.equal(task(r, fg).state, 'running');
  });

  it('with no task of the type ready: an empty mcp, or a type that no longer exists, resolves; a declared mcp stays', async () => {
    const r = setup({ claude: { tokens: ['owner'] } });
    r.cfg.agents.get('fact-gatherer')!.mcp = [];
    r.cfg.agents.get('judge')!.mcp = ['search:query'];
    seed(r, mcpKey('fact-gatherer'));
    seed(r, mcpKey('judge'));
    seed(r, mcpKey('no-such-type'));
    seed(r, 'anthropic-cap:second');   // another engineer issue: not this rule's
    await r.s.start();
    await tick(r);
    assert.deepEqual(openKeys(r), ['anthropic-cap:second', mcpKey('judge')].sort());
    await tick(r);
    assert.deepEqual(openKeys(r), ['anthropic-cap:second', mcpKey('judge')].sort(), 'stable over ticks');
  });
});
