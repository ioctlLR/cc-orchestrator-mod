// Sub-item 3c: the out-artifact check at a handoff (STEP-3-PLAN §3 3c, §2 3c "policy/gate.ts", §1 "Output routes";
// DESIGN §4a Out, §4 Templates "Nodes declare named artifacts", §6 Prose and guards: an earlier check when failure is
// late and costly; G471, G475). The validator itself is test/templates/cards.test.ts's; the harness is
// gate-claude-names.test.ts's, cut down, with a per-task artifact dir.
//
// Seam (src/policy/gate.ts, src/policy/evaluate.ts):
//   RULES gains 'gate.out-artifact'.
//   PolicyGate's constructor deps are unchanged (no new dep, so daemon/wire.ts, 3i/3j's file, is untouched): the
//   list is read by the gate from the dir the writer could write, `<ref.ctx.task.artifactDir>/<name without []>.json`
//   (artifacts.ts' artifactFile naming), with DiskArtifacts.readArtifact's safety rules: no symlink followed
//   (O_NOFOLLOW), a regular file only, at most ARTIFACT_MAX_BYTES, JSON.parse'd; anything else reads as absent. The
//   file must be opened O_RDONLY | O_NOFOLLOW | O_NONBLOCK and fstat'd before any read, so a FIFO planted at the name
//   cannot hang the gate (the FIFO row below only shows the symptom). In production ctx.task.artifactDir is
//   <tasks>/<task>/artifacts, the same file the spawn reads.
//
// Rules pinned here:
// O1  In #resultTool, AFTER the handoff's own citation check passes: a `fleet_handoff` (bare or `mcp__fleet__`) with
//     outcome 'done' on a task whose out_artifacts holds a name ending '[]' is allowed only when that file parses and
//     passes checkCards (artifactDir: ctx.task.artifactDir, maxCards: policy.max_cards, validate: the gate's citation
//     validator over the call's tree with required true); otherwise deny { rule: 'gate.out-artifact', reason } naming
//     the first failure (the item index for an item's failure). One tool_calls row, verdict 'deny', that rule.
// O2  A handoff whose own citations fail is `gate.citations`, whatever the list holds (the citation check first).
// O3  `blocked` and `gave-up` handoffs are not checked; nor are fleet_ask and fleet_escalate; nor a task with no '[]'
//     output (a junk cards.json in its dir, not one of its outputs, changes nothing; O5 for its own outputs).
// O4  The file is read at the check, from this task's own dir: another task's valid list does not count, and a list
//     fixed after a deny passes the next handoff.
// O5  G527 (orchestrator ruling, 3c test review, 2026-11-05): a Claude producer may write `<out>.json` in its artifact
//     dir only for a list output (`cards[]`); for a non-list output its handoff citations are authoritative. A done
//     handoff on a task with a non-list output `<o>` is denied `gate.out-artifact` (the reason naming `<o>`) when
//     `<artifactDir>/<o>.json` exists in any form (lstat: a file, junk, empty, a symlink). So first-turn.ts's
//     file-over-citations path (a holder's <name>.json supersedes its citations) only ever sees checked lists.
// Bounds (orchestrator ruling): over ARTIFACT_MAX_BYTES the list reads as absent (denied); a deny reason, and its
//     tool_calls row, is at most 2000 characters, whatever the list quotes.
// Revision rounds (checkDelta, 3h) are not pinned here.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, SEED_BUDGET_MS } from '../helpers/store.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { agentType, call, makeCtx, policyTree, ruleIds } from './ctx.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { AgentType, FleetConfig } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { CitationGroup, TaskId } from '../../src/domain.ts';
import type { ToolCall } from '../../src/policy/evaluate.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import { ARTIFACT_MAX_BYTES } from '../../src/ports/artifacts.ts';
import { PolicyGate, type AttemptRef, type GateEvent } from '../../src/policy/gate.ts';

const t = policyTree();                       // the worktree: src/a.ts (one line)
const judge = agentType('judge');
const cardWriter: AgentType = { ...agentType('producer'), name: 'card-writer', tools: [...agentType('producer').tools, 'Write', 'Edit'] };
const P = (name: string): string => `mcp__fleet__${name}`;

interface H { store: Store; cfg: FleetConfig; gate: PolicyGate; root: string }
let h: H;

function setup(): H {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, []);
  const tree = fsTreeView(t.worktree, 'rev1');
  const engine = { events: [] as GateEvent[], async handle(ev: GateEvent) { this.events.push(ev); } };
  const gate = new PolicyGate({ store, config: () => cfg, clock, engine, citations: createCitationValidator(), tree: () => tree });
  return { store, cfg, gate, root: realpathSync(tmpDir('fleetd-out-artifact-')) };
}

/** A running decompose-like task with its own artifact dir <root>/tasks/<id>/artifacts. */
function seed(o: { out?: string[]; type?: AgentType } = {}): AttemptRef & { art: string } {
  const type = o.type ?? cardWriter;
  const root = seedPipeline(h.store, { account: 'owner', template: 'software-like' });
  const task: TaskId = h.store.tasks.insert({
    template: 'software-like', node: 'decompose', fn: 'produce', root, seq: 1, state: 'running',
    performer: { kind: 'agent', type: type.name }, agent_type: type.name, out_artifacts: o.out ?? ['cards[]'],
    max_attempts: 2, budget_active_ms: SEED_BUDGET_MS, created_by: 'test',
  });
  const attempt = h.store.attempts.start({ task, endpoint: 'anthropic', model: 'opus', account: 'owner', agent_type_def: type, template_def: {} });
  const art = join(h.root, 'tasks', String(task), 'artifacts');
  mkdirSync(art, { recursive: true });
  const ctx = makeCtx(type, { taskId: task });
  return { task, attempt, ctx: { ...ctx, task: { ...ctx.task, artifactDir: art } }, art };
}

const groupOf = (header: string, path: string, extra: Record<string, unknown> = {}): CitationGroup =>
  ({ header, citations: [{ path, ...extra }] }) as CitationGroup;

/** Card files and a valid two-card list in `art`; returns the list. */
function layCards(art: string): unknown[] {
  writeFileSync(join(art, 'card-0.md'), '# add sub\n');
  writeFileSync(join(art, 'card-1.md'), '# add mul\n');
  const list = [
    { input: [groupOf('Card 0: add sub', join(art, 'card-0.md')), groupOf('Touches', 'src/a.ts', { lines: [[1, 1]] })] },
    { input: [groupOf('Card 1: add mul', join(art, 'card-1.md'))], deps: [0] },
  ];
  writeFileSync(join(art, 'cards.json'), JSON.stringify(list));
  return list;
}
const writeList = (art: string, v: unknown): void => writeFileSync(join(art, 'cards.json'), typeof v === 'string' ? v : JSON.stringify(v));

/** The handoff, citing the list file whole (a valid citation whenever the file is a regular file). */
const handoff = (ref: { art: string }, outcome = 'done', citations?: CitationGroup[], bare = false): ToolCall =>
  call(bare ? 'fleet_handoff' : P('fleet_handoff'), {
    outcome, summary: 'two cards',
    citations: citations ?? [groupOf('The card list', join(ref.art, 'card-0.md'))],
  });

const check = (ref: AttemptRef, c: ToolCall) => h.gate.check(ref, c, { signal: new AbortController().signal, callId: 'toolu_x' });
const rows = (ref: AttemptRef) => h.store.attempts.toolCalls(ref.attempt);

async function denied(ref: AttemptRef, c: ToolCall, re: RegExp = /./): Promise<string> {
  const r = await check(ref, c);
  assert.equal(r.allow, false, `denied: ${JSON.stringify(r)}`);
  const d = r as { rule?: string; reason: string };
  assert.equal(d.rule, 'gate.out-artifact', JSON.stringify(r));
  assert.match(d.reason, re);
  const rs = rows(ref);
  assert.equal(rs.length, 1, 'one tool_calls row');
  assert.equal(rs[0]!.verdict, 'deny');
  assert.equal(rs[0]!.rule, 'gate.out-artifact');
  return d.reason;
}
async function allowed(ref: AttemptRef, c: ToolCall): Promise<void> {
  const r = await check(ref, c);
  assert.equal(r.allow, true, `allowed: ${JSON.stringify(r)}`);
  assert.equal(rows(ref).at(-1)!.verdict, 'allow');
}

beforeEach(() => { h = setup(); });
afterEach(() => h.store.close());

// ---------------------------------------------------------------------------------------------------------------------

describe('RULES (10a)', () => {
  it('RULES includes gate.out-artifact', () => assert.ok(ruleIds().includes('gate.out-artifact')));
});

describe('O1 control: a valid list passes', () => {
  it('done, cards.json valid → allow with the handoff\'s pinned citations', async () => {
    const ref = seed();
    layCards(ref.art);
    const r = await check(ref, handoff(ref));
    assert.equal(r.allow, true, JSON.stringify(r));
    assert.equal((r as { pinned?: CitationGroup[] }).pinned?.length, 1);
    assert.equal(rows(ref)[0]!.rule, null);
  });
  it('the bare name too', async () => {
    const ref = seed();
    layCards(ref.art);
    await allowed(ref, handoff(ref, 'done', undefined, true));
  });
});

describe('O1 a bad list is denied gate.out-artifact, naming the first failure', () => {
  it('no cards.json (the setup would pass with one: see O1 control)', async () => {
    const ref = seed();
    layCards(ref.art);
    rmSync(join(ref.art, 'cards.json'));
    await denied(ref, handoff(ref));
  });
  it('not JSON', async () => {
    const ref = seed();
    layCards(ref.art);
    writeList(ref.art, '[{"input": ');
    await denied(ref, handoff(ref));
  });
  it('an empty list', async () => {
    const ref = seed();
    layCards(ref.art);
    writeList(ref.art, []);
    await denied(ref, handoff(ref));
  });
  it('item 1 cites a worktree file not in the tree: the reason names item 1', async () => {
    const ref = seed();
    const list = layCards(ref.art) as { input: CitationGroup[] }[];
    list[1]!.input.push(groupOf('Touches', 'src/missing.ts'));
    writeList(ref.art, list);
    const reason = await denied(ref, handoff(ref), /item 1\b/);
    assert.match(reason, /src\/missing\.ts/);
  });
  it('item 0\'s card file is in another task\'s artifact dir', async () => {
    const ref = seed();
    const other = seed();
    const list = layCards(ref.art) as { input: CitationGroup[] }[];
    layCards(other.art);
    list[0]!.input[0] = groupOf('Card 0: add sub', join(other.art, 'card-0.md'));
    writeList(ref.art, list);
    await denied(ref, handoff(ref), /item 0\b/);
  });
  it('item 0\'s card file is cited by lines, not whole', async () => {
    const ref = seed();
    const list = layCards(ref.art) as { input: CitationGroup[] }[];
    list[0]!.input[0] = groupOf('Card 0: add sub', join(ref.art, 'card-0.md'), { lines: [[1, 1]] });
    writeList(ref.art, list);
    await denied(ref, handoff(ref), /item 0\b/);
  });
  it('over policy.max_cards', async () => {
    const ref = seed();
    layCards(ref.art);
    (h.cfg.policy as unknown as { max_cards: number }).max_cards = 1;
    await denied(ref, handoff(ref), /split/i);
  });
  it('cards.json is a symlink to a valid list outside the dir (not followed)', async () => {
    const ref = seed();
    const list = layCards(ref.art);
    const elsewhere = join(h.root, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify(list));
    rmSync(join(ref.art, 'cards.json'));
    symlinkSync(elsewhere, join(ref.art, 'cards.json'));
    await denied(ref, handoff(ref));
  });
  it('cards.json is a symlink to a valid list inside the dir (still not followed)', async () => {
    const ref = seed();
    const list = layCards(ref.art);
    writeList(ref.art, list);
    writeFileSync(join(ref.art, 'real.json'), JSON.stringify(list));
    rmSync(join(ref.art, 'cards.json'));
    symlinkSync('real.json', join(ref.art, 'cards.json'));
    await denied(ref, handoff(ref));
  });
  it('cards.json is a directory', async () => {
    const ref = seed();
    layCards(ref.art);
    rmSync(join(ref.art, 'cards.json'));
    mkdirSync(join(ref.art, 'cards.json'));
    await denied(ref, handoff(ref));
  });
  it('cards.json is a FIFO: denied, and the check does not block', async () => {
    const ref = seed();
    layCards(ref.art);
    rmSync(join(ref.art, 'cards.json'));
    execFileSync('mkfifo', [join(ref.art, 'cards.json')]);
    const timeout = new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), 2000).unref());
    const r = await Promise.race([check(ref, handoff(ref)), timeout]);
    assert.notEqual(r, 'blocked', 'the check returned');
    assert.equal((r as { rule?: string }).rule, 'gate.out-artifact');
  });
});

describe('O2 the handoff\'s own citations first', () => {
  it('bad handoff citations and a bad list → gate.citations', async () => {
    const ref = seed();
    writeList(ref.art, 'junk');
    const r = await check(ref, handoff(ref, 'done', [groupOf('', 'src/a.ts')]));
    assert.equal(r.allow, false);
    assert.equal((r as { rule?: string }).rule, 'gate.citations');
  });
});

describe('O3 what is not checked', () => {
  for (const outcome of ['blocked', 'gave-up']) {
    it(`a ${outcome} handoff with no list → allowed`, async () => {
      const ref = seed();
      layCards(ref.art);
      rmSync(join(ref.art, 'cards.json'));
      await allowed(ref, handoff(ref, outcome));
    });
  }
  it('fleet_escalate with a junk list → allowed', async () => {
    const ref = seed();
    layCards(ref.art);
    writeList(ref.art, 'junk');
    await allowed(ref, call(P('fleet_escalate'), { reason: 'the spec contradicts itself', citations: [groupOf('Why', 'src/a.ts')] }));
  });
  it('fleet_ask with a junk list → allowed', async () => {
    const ref = seed();
    layCards(ref.art);
    writeList(ref.art, 'junk');
    await allowed(ref, call(P('fleet_ask'), { question: 'one card or two?', citations: [groupOf('Which', 'src/a.ts')] }));
  });
  it('a task with no list output (fact-sheet) and a junk cards.json (not one of its outputs) → allowed', async () => {
    const ref = seed({ out: ['fact-sheet'] });
    layCards(ref.art);
    writeList(ref.art, 'junk');
    await allowed(ref, handoff(ref));
  });
});

describe('O5 G527: no <out>.json for a non-list output', () => {
  for (const [label, body] of [['a valid-looking JSON value', JSON.stringify([{ header: 'h', citations: [{ path: 'src/a.ts' }] }])], ['junk', 'junk'], ['an empty file', '']] as const) {
    it(`fact-sheet.json present (${label}) on a fact-sheet task → gate.out-artifact`, async () => {
      const ref = seed({ out: ['fact-sheet'] });
      layCards(ref.art);
      writeFileSync(join(ref.art, 'fact-sheet.json'), body);
      await denied(ref, handoff(ref), /fact-sheet/);
    });
  }
  it('a symlink at fact-sheet.json counts as present', async () => {
    const ref = seed({ out: ['fact-sheet'] });
    layCards(ref.art);
    symlinkSync(join(ref.art, 'card-0.md'), join(ref.art, 'fact-sheet.json'));
    await denied(ref, handoff(ref), /fact-sheet/);
  });
  it('control: no fact-sheet.json → allowed (the citations are the fact sheet)', async () => {
    const ref = seed({ out: ['fact-sheet'] });
    layCards(ref.art);
    await allowed(ref, handoff(ref));
  });
  it('a task with a list and a non-list output: the list passes but spec.json is present → denied', async () => {
    const ref = seed({ out: ['cards[]', 'spec'] });
    layCards(ref.art);
    writeFileSync(join(ref.art, 'spec.json'), '{}');
    await denied(ref, handoff(ref), /spec/);
  });
});

describe('size and reason bounds', () => {
  it('a valid list padded with spaces to ARTIFACT_MAX_BYTES + 1 → denied', async () => {
    const ref = seed();
    const list = JSON.stringify(layCards(ref.art));
    writeList(ref.art, list + ' '.repeat(ARTIFACT_MAX_BYTES + 1 - Buffer.byteLength(list)));
    await denied(ref, handoff(ref));
  });
  it('control: the same list padded to exactly ARTIFACT_MAX_BYTES → allowed', async () => {
    const ref = seed();
    const list = JSON.stringify(layCards(ref.art));
    writeList(ref.art, list + ' '.repeat(ARTIFACT_MAX_BYTES - Buffer.byteLength(list)));
    await allowed(ref, handoff(ref));
  });
  it('a list quoting a 20k-character path: the deny reason is at most 2000 characters', async () => {
    const ref = seed();
    const list = layCards(ref.art) as { input: CitationGroup[] }[];
    list[1]!.input.push(groupOf('Touches', `src/${'x'.repeat(20_000)}.ts`));
    writeList(ref.art, list);
    const reason = await denied(ref, handoff(ref));
    assert.ok(reason.length <= 2000, `reason length ${reason.length}`);
    assert.ok((rows(ref)[0]!.reason ?? '').length <= 2000, 'the row\'s reason too');
  });
});

describe('O4 read at the check, from this task\'s own dir', () => {
  it('another task\'s valid list does not count', async () => {
    const other = seed();
    layCards(other.art);
    const ref = seed();
    writeFileSync(join(ref.art, 'card-0.md'), '# own\n');
    await denied(ref, handoff(ref));
  });
  it('denied, the list fixed, the next handoff passes', async () => {
    const ref = seed();
    const list = layCards(ref.art);
    writeList(ref.art, []);
    await denied(ref, handoff(ref));
    writeList(ref.art, list);
    const r = await check(ref, handoff(ref));
    assert.equal(r.allow, true, JSON.stringify(r));
  });
});
