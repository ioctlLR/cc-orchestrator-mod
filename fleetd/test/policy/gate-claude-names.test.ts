// Sub-item 4d: G61 at the gate (STEP-2-PLAN §3 Item 4 "4d", G433; STEP-4-PLAN G61 as amended; DESIGN §6 rule ids,
// §10 the agent's tools). The mod lists the agent role's tools as `mcp__fleet__<name>`, so a claude process's wire
// hook reports `mcp__fleet__fleet_verdict`, not `fleet_verdict`.
//
// Pinned here (the harness is gate.test.ts's, cut down):
// - On backend 'claude', PolicyGate.check maps call.tool through fleetToolName (classify.ts) before anything reads
//   it: the evaluator, RESULT_TOOLS (citations validated), CHECK_ONLY (gate.check-only), stopping's "only
//   fleet_handoff", the git-tools rule and the tool_calls row all see the bare name. tool_calls.tool holds the bare
//   name; tool_calls.input and call_id are the call's as issued.
// - An `mcp__fleet__<x>` on 'claude' with <x> outside the closed claude set is denied with rule
//   `fleet.unknown-tool` (a RuleId), recorded under the name as issued (it has no bare name), and never held as an
//   ask, even when the type's `mcp` list names `fleet:<x>`. The validator is not consulted.
// - On backend 'esa' nothing is stripped: `mcp__fleet__fleet_handoff` is an MCP call as today (not among a type's
//   tools unless its `mcp` lists `fleet:fleet_handoff`, then ask.mcp), recorded under the name as issued, and is
//   never a result tool.
// - RULES gains `fleet.unknown-tool` and item 4's ids: `claude.unknown-callback` (G459), `claude.outcome-recorded`
//   (G435), `claude.stop` (G444), `claude.internal` (10a).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, SEED_BUDGET_MS } from '../helpers/store.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { fsTreeView, type FsTreeView } from '../helpers/tree-view.ts';
import { STOP_REASON, agentType, call, makeCtx, policyTree, ruleIds, type CtxOptions } from './ctx.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { AgentType, FleetConfig } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { CitationGroup, Fn, TaskId } from '../../src/domain.ts';
import type { ToolCall } from '../../src/policy/evaluate.ts';
import { createCitationValidator, type CitationValidator } from '../../src/policy/citations.ts';
import { PolicyGate, type AttemptRef, type GateEvent } from '../../src/policy/gate.ts';

const t = policyTree();
const judge = agentType('judge');            // claude, read-only, git: true
const diag = agentType('diag');              // claude, no git
const producer = agentType('producer');      // claude producer, git (D-P19(2): a judge lists no handoff)
const implementer = agentType('implementer'); // esa, writable

// ---------------------------------------------------------------------------------------
// Harness.

class FakeEngine {
  events: GateEvent[] = [];
  async handle(ev: GateEvent): Promise<void> {
    this.events.push(ev);
  }
}

interface SpyValidator extends CitationValidator { calls: number }
function spyValidator(): SpyValidator {
  const real = createCitationValidator();
  const v: SpyValidator = {
    calls: 0,
    validate(groups, ctx) {
      v.calls++;
      return real.validate(groups, ctx);
    },
    manifest: (groups, current) => real.manifest(groups, current),
  };
  return v;
}

interface H { clock: FakeClock; store: Store; cfg: FleetConfig; engine: FakeEngine; validator: SpyValidator; tree: FsTreeView; gate: PolicyGate }
let h: H;

function setup(): H {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, [], 'the basic config tree loads cleanly');
  const engine = new FakeEngine();
  const validator = spyValidator();
  const tree = fsTreeView(t.worktree, 'rev1');
  const gate = new PolicyGate({ store, config: () => cfg, clock, engine, citations: validator, tree: () => tree });
  return { clock, store, cfg, engine, validator, tree, gate };
}

interface SeedOpts { type?: AgentType; node?: string; fn?: Fn; out?: string[]; ctx?: CtxOptions }

function seedAttempt(o: SeedOpts = {}): AttemptRef {
  const type = o.type ?? judge;
  const root = seedPipeline(h.store, { account: 'owner', template: 'software-like' });
  h.store.db.prepare('UPDATE pipelines SET template_def = ? WHERE root = ?')
    .run(JSON.stringify(h.cfg.templates.get('software-like')), root);
  const task: TaskId = h.store.tasks.insert({
    template: 'software-like', node: o.node ?? 'judge-tests', fn: o.fn ?? 'check', root, seq: 1, state: 'running',
    performer: type.name === 'judge' ? { kind: 'judge' } : { kind: 'agent', type: type.name }, agent_type: type.name === 'judge' ? null : type.name, out_artifacts: o.out ?? [],
    max_attempts: 2, budget_active_ms: SEED_BUDGET_MS, created_by: 'test',
  });
  const attempt = h.store.attempts.start({
    task, endpoint: type.model !== undefined ? 'anthropic' : 'llama-router', model: type.model ?? 'flash-next',
    account: 'owner', agent_type_def: type, template_def: {},
  });
  return { task, attempt, ctx: makeCtx(type, { taskId: task, ...o.ctx }) };
}

const sig = (): AbortSignal => new AbortController().signal;
const check = (ref: AttemptRef, c: ToolCall, callId?: string) =>
  h.gate.check(ref, c, { signal: sig(), ...(callId !== undefined ? { callId } : {}) });
const rows = (ref: AttemptRef) => h.store.attempts.toolCalls(ref.attempt);
const only = (ref: AttemptRef) => {
  const r = rows(ref);
  assert.equal(r.length, 1, 'one tool_calls row per check');
  return r[0]!;
};

const cite = (header: string, path = 'src/a.ts'): CitationGroup[] => [{ header, citations: [{ path, lines: [[1, 1]] }] }];
const P = (name: string): string => `mcp__fleet__${name}`;

beforeEach(() => { h = setup(); });
afterEach(() => h.store.close());

// ---------------------------------------------------------------------------------------

describe('RULES carries 4d\'s and item 4\'s rule ids (10a)', () => {
  for (const id of ['fleet.unknown-tool', 'claude.unknown-callback', 'claude.outcome-recorded', 'claude.stop', 'claude.internal']) {
    it(`RULES includes ${id}`, () => assert.ok(ruleIds().includes(id), `RULES lacks ${id}`));
  }
});

describe('claude: a prefixed result tool is the bare result tool (RESULT_TOOLS, CHECK_ONLY)', () => {
  it('mcp__fleet__fleet_verdict on a check node: allowed, citations validated and pinned, row holds fleet_verdict', async () => {
    const ref = seedAttempt();
    const c = call(P('fleet_verdict'), { decision: 'accept', notes: 'n', citations: cite('the fix') });
    const r = await check(ref, c, 'toolu_1');
    assert.equal(r.allow, true, JSON.stringify(r));
    assert.ok(r.allow && Array.isArray(r.pinned) && r.pinned.length === 1, 'a result tool returns its pinned groups');
    assert.equal(h.validator.calls, 1, 'the validator ran: the gate saw a result tool');
    const row = only(ref);
    assert.equal(row.tool, 'fleet_verdict');
    assert.deepEqual(row.input, c.input, 'input as issued');
    assert.equal(row.call_id, 'toolu_1');
    assert.equal(row.verdict, 'allow');
    assert.equal(row.rule, null);
  });

  it('mcp__fleet__fleet_verdict on a produce node: gate.check-only, row holds fleet_verdict', async () => {
    const ref = seedAttempt({ node: 'implement', fn: 'produce' });
    const r = await check(ref, call(P('fleet_verdict'), { decision: 'accept', notes: 'n', citations: [] }));
    assert.equal(r.allow, false);
    assert.equal(!r.allow && r.rule, 'gate.check-only');
    const row = only(ref);
    assert.equal(row.tool, 'fleet_verdict');
    assert.equal(row.rule, 'gate.check-only');
  });

  it('mcp__fleet__fleet_answer on a produce node: gate.check-only', async () => {
    const ref = seedAttempt({ node: 'implement', fn: 'produce' });
    const r = await check(ref, call(P('fleet_answer'), { answer: 'a', citations: [] }));
    assert.equal(!r.allow && r.rule, 'gate.check-only');
    assert.equal(only(ref).tool, 'fleet_answer');
  });

  it('mcp__fleet__fleet_handoff with a citation that does not resolve: gate.citations (validated as a result tool)', async () => {
    const ref = seedAttempt({ type: producer, node: 'implement', fn: 'produce' });
    const r = await check(ref, call(P('fleet_handoff'), { outcome: 'done', summary: 's', citations: cite('x', 'src/nope.ts') }));
    assert.equal(!r.allow && r.rule, 'gate.citations');
    assert.equal(h.validator.calls, 1);
    assert.equal(only(ref).tool, 'fleet_handoff');
  });

  for (const name of ['fleet_ask', 'fleet_escalate', 'fleet_handoff']) {
    it(`mcp__fleet__${name} with no citations: allowed, validated, row holds ${name}`, async () => {
      const ref = seedAttempt({ type: producer, node: 'implement', fn: 'produce' });
      const r = await check(ref, call(P(name), { question: 'q', reason: 'r', outcome: 'done', summary: 's', citations: [] }));
      assert.equal(r.allow, true, JSON.stringify(r));
      assert.equal(h.validator.calls, 1);
      assert.equal(only(ref).tool, name);
    });
  }
});

describe('claude: the git tools under their bare names', () => {
  it('mcp__fleet__fleet_git_status on a git type: allowed, not a result tool, row holds fleet_git_status', async () => {
    const ref = seedAttempt();
    const r = await check(ref, call(P('fleet_git_status'), {}));
    assert.deepEqual(r, { allow: true });
    assert.equal(h.validator.calls, 0);
    assert.equal(only(ref).tool, 'fleet_git_status');
  });

  it('mcp__fleet__fleet_git_log on a type without git: tool.not-among, row holds fleet_git_log', async () => {
    const ref = seedAttempt({ type: diag, node: 'implement', fn: 'produce' });
    const r = await check(ref, call(P('fleet_git_log'), { args: [] }));
    assert.equal(!r.allow && r.rule, 'tool.not-among');
    assert.match(!r.allow ? r.reason : '', /^fleet_git_log is not among/, 'the reason names the bare tool');
    const row = only(ref);
    assert.equal(row.tool, 'fleet_git_log');
    assert.equal(row.rule, 'tool.not-among');
  });
});

describe('claude: stopping lets only fleet_handoff through, prefixed or not', () => {
  it('stopping: mcp__fleet__fleet_handoff is allowed; mcp__fleet__fleet_verdict and mcp__fleet__fleet_git_status are stop.handoff-only', async () => {
    const ref = seedAttempt({ type: producer, node: 'implement', fn: 'produce', ctx: { stopping: true } });
    const ok = await check(ref, call(P('fleet_handoff'), { outcome: 'gave-up', summary: 'stopped', citations: [] }));
    assert.equal(ok.allow, true, JSON.stringify(ok));
    for (const name of ['fleet_verdict', 'fleet_git_status']) {
      const r = await check(ref, call(P(name), { decision: 'accept', notes: 'n', citations: [] }));
      assert.equal(r.allow, false);
      assert.equal((r as { rule?: string }).rule, 'stop.handoff-only');
      assert.ok((r as { reason?: string }).reason?.includes(STOP_REASON), `reason names the stop: ${String((r as { reason?: string }).reason)}`);
    }
    assert.deepEqual(rows(ref).map((x) => x.tool), ['fleet_handoff', 'fleet_verdict', 'fleet_git_status']);
  });

  it('a tripped error streak (recordResult under prefixed names) still lets mcp__fleet__fleet_handoff through', async () => {
    const ref = seedAttempt({ type: producer, node: 'implement', fn: 'produce' });
    for (let i = 0; i < h.cfg.loops.error_streak; i++) {
      h.gate.recordResult(ref, { tool: P('fleet_git_status'), isError: true, denied: false });
    }
    assert.ok(h.engine.events.some((e) => e.kind === 'attempt-failed'), 'the streak tripped');
    const r = await check(ref, call(P('fleet_handoff'), { outcome: 'gave-up', summary: 's', citations: [] }));
    assert.equal(r.allow, true, JSON.stringify(r));
    const d = await check(ref, call(P('fleet_git_status'), {}));
    assert.equal(!d.allow && d.rule, 'stop.handoff-only');
  });
});

describe('claude: an mcp__fleet__ name outside the closed set is denied fleet.unknown-tool', () => {
  const names = [
    'fleet_bogus', 'fleet_assign', 'fleet_status', 'fleet_git_push', 'ask_parent', 'Read', 'Bash', '',
    'mcp__fleet__fleet_verdict', 'FLEET_VERDICT',
  ];
  for (const name of names) {
    it(`${JSON.stringify(P(name))} → deny fleet.unknown-tool, recorded under the name as issued`, async () => {
      const ref = seedAttempt();
      const c = call(P(name), { file_path: 'src/a.ts', command: 'ls', citations: [] });
      const r = await check(ref, c, 'toolu_u');
      assert.equal(r.allow, false);
      assert.equal(!r.allow && r.rule, 'fleet.unknown-tool');
      assert.ok(!r.allow && typeof r.reason === 'string' && r.reason.length > 0, 'a deny carries a reason');
      assert.equal(h.validator.calls, 0, 'never validated as a result tool');
      const row = only(ref);
      assert.equal(row.tool, P(name));
      assert.equal(row.verdict, 'deny');
      assert.equal(row.rule, 'fleet.unknown-tool');
      assert.equal(row.call_id, 'toolu_u');
      assert.deepEqual(h.store.asks.pending(), []);
    });
  }

  it('denied, never asked, even when a writable claude type lists fleet:<x> among its MCP tools', async () => {
    const wide: AgentType = { ...structuredClone(diag), name: 'wide', mcp: ['fleet:fleet_bogus'] };
    const ref = seedAttempt({ type: wide, node: 'implement', fn: 'produce', ctx: { readOnly: false } });
    // Never await a call that may be held: settle it by aborting once the macrotask has passed.
    const ac = new AbortController();
    const p = h.gate.check(ref, call(P('fleet_bogus'), {}), { signal: ac.signal });
    await new Promise((r) => setImmediate(r));
    const pending = h.store.asks.pending();
    const events = [...h.engine.events];
    ac.abort();
    const r = await p;
    assert.deepEqual(pending, [], 'no ask');
    assert.deepEqual(events, [], 'nothing parked');
    assert.equal(!r.allow && r.rule, 'fleet.unknown-tool');
  });
});

describe('esa: mcp__fleet__ means nothing; the call is an MCP call as today', () => {
  it('mcp__fleet__fleet_handoff on an esa type without that MCP tool: tool.not-among, not validated, raw name recorded', async () => {
    const ref = seedAttempt({ type: implementer, node: 'implement', fn: 'produce' });
    const r = await check(ref, call(P('fleet_handoff'), { outcome: 'done', summary: 's', citations: [] }));
    assert.equal(!r.allow && r.rule, 'tool.not-among');
    assert.equal(h.validator.calls, 0, 'not a result tool on esa');
    const row = only(ref);
    assert.equal(row.tool, P('fleet_handoff'));
    assert.equal(row.rule, 'tool.not-among');
  });

  it('mcp__fleet__fleet_bogus on esa: tool.not-among, never fleet.unknown-tool', async () => {
    const ref = seedAttempt({ type: implementer, node: 'implement', fn: 'produce' });
    const r = await check(ref, call(P('fleet_bogus'), {}));
    assert.equal(!r.allow && r.rule, 'tool.not-among');
    assert.equal(only(ref).tool, P('fleet_bogus'));
  });

  it('mcp__fleet__fleet_handoff on an esa type that lists fleet:fleet_handoff: held as ask.mcp under the raw name', async () => {
    const withMcp: AgentType = { ...structuredClone(implementer), name: 'impl-mcp', mcp: ['fleet:fleet_handoff'] };
    const ref = seedAttempt({ type: withMcp, node: 'implement', fn: 'produce' });
    const ac = new AbortController();
    const p = h.gate.check(ref, call(P('fleet_handoff'), { outcome: 'done', summary: 's', citations: [] }), { signal: ac.signal });
    await new Promise((r) => setImmediate(r));
    const asks = h.store.asks.pending();
    assert.equal(asks.length, 1, 'one ask: an MCP call reaches past the sandbox');
    assert.equal(asks[0]!.tool, P('fleet_handoff'));
    ac.abort();
    const r = await p;
    assert.equal(!r.allow && r.rule, 'ask.mcp');
    assert.equal(h.validator.calls, 0);
    assert.equal(only(ref).tool, P('fleet_handoff'));
  });
});

describe('claude: bare names and other MCP names are unchanged', () => {
  it('a bare fleet_verdict on a check node is still allowed and recorded bare', async () => {
    const ref = seedAttempt();
    const r = await check(ref, call('fleet_verdict', { decision: 'accept', notes: 'n', citations: [] }));
    assert.equal(r.allow, true, JSON.stringify(r));
    assert.equal(only(ref).tool, 'fleet_verdict');
  });

  it('mcp__github__get_issue on claude is an MCP call (tool.not-among for a type without it), recorded as issued', async () => {
    const ref = seedAttempt();
    const r = await check(ref, call('mcp__github__get_issue', { n: 1 }));
    assert.equal(!r.allow && r.rule, 'tool.not-among');
    assert.equal(only(ref).tool, 'mcp__github__get_issue');
  });

  it('a built-in on claude is untouched: Read inside the worktree is allowed and recorded as Read', async () => {
    const ref = seedAttempt();
    const r = await check(ref, call('Read', { file_path: 'src/a.ts' }));
    assert.deepEqual(r, { allow: true });
    assert.equal(only(ref).tool, 'Read');
  });
});
