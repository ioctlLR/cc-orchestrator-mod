// 3h: revisions (STEP-3-PLAN §3 3h, §2 3h, §0 "Nothing emits the `delta` event", §1 "Output routes"; §6 G482, G483,
// G484, G475; DESIGN §4 Revisions "the card writer returns a delta: cards kept, cards revised, unintegrated cards
// cancelled, and new cards", "The reviser writes the revised card or spec to its artifact dir and returns
// fleet_verdict { decision: spec-revision, revised, … }, with revised citing that file", §4a In (a worker reads only its
// worktree and exchange dir), §6 Prose and guards (an earlier check when failure is late and costly)). The first-turn
// half (decompose sees the existing cards, G482; its output line names delta.json) is in test/exchange/first-turn.test.ts.
// This file also holds the 3h gate rows (D-G*, R-G*): the plan's file list names no gate test, so they sit here as
// their own sections; the orchestrator may move them to test/policy/.
//
// Seam:
//   - src/templates/cards.ts:
//       export function checkDelta(value: unknown, validate: GroupsValidate, o: { artifactDir: string; maxCards: number }):
//         { ok: true; delta: CardDelta } | { ok: false; reason: string };
//     checkCards' third argument and rules, applied to delta.json's cards (plan §3 3h "added and revised cards follow
//     G475"; the brief: "delta.json goes through the same checks as cards.json (schema, artifact-dir files, caps)").
//     Never throws; reason at most REASON_MAX characters.
//   - src/templates/plan.ts: Op { op: 'deliver-delta'; task: TaskId; spec: TaskId; from: TaskId } (§2 3h; `task` by
//     ruling, 2026-11-05: the decompose holding the delta, equal to `from`, so a failure escalates on it), an effect queued by
//     routing.ts complete() in the same plan that moves the round to phase 'delta' (routing.ts:187), `from` the latest
//     done decompose (the latest done task declaring the spawn's `over`). Suggested, not pinned (advisor, 3h tests): an
//     async effect (ASYNC_EFFECT_OPS) whose port returns the checked CardDelta and whose follow-up is planDelta's plan,
//     so handle() of check-cards' accept resolves only after the delta is applied (engine.ts awaits each effect and its
//     follow-up). These tests assert after that await plus a few ticks; they never send { kind: 'delta' } themselves.
//   - the port (src/ports/fleet-ports.ts, "the deliver-delta port"): FleetPorts built with only { store, paths,
//     artifacts, git } (as below) must deliver the delta; nothing else is wired here, so its default works from the
//     store and the artifacts sub-port. It reads `<tasks>/<from>/artifacts/delta.json` without following links, runs
//     checkDelta (shape, G475 first groups in the decompose's dir, max_cards; the worktree half of the validator is the
//     gate's, at the handoff) and deltaRefusal, and makes the copy check 3d's copyRefusal makes, all before any change.
//     Ports gains deliverDelta(spec: TaskRow, from: TaskRow, key?: number): Promise<CardDelta>, rejecting with the reason
//     (FakePorts implements it: the laid `delta` artifact, or "delta.json missing").
//   - a refusal (ruling, 2026-11-05, replacing G483's "on the spec root"): an open escalation on the DECOMPOSE task that
//     holds the delta, its trigger the engine's effect trigger carrying the op ({ kind: 'effect', effect:
//     'deliver-delta', error, op }, engine.ts #effectEscalation), rung 'judge'; nothing changed; the round stays in
//     phase 'delta'. At the rung: accept re-issues the effect (a fixed delta.json then delivers; a repeat refusal of
//     the same deliver-delta, same decompose and same from, escalates straight to the user rung, as 3d's #cardFailed
//     does for card writes; ruling); send-back targets decompose, puts the round back to phase
//     'cards' and re-runs decompose with the rung's notes (still a revision round: the cards exist).
//   - copies (G476, G529 as 3d): an added card's files land in its new root's artifact dir (3d's spawn path with `from`,
//     already built); a revised card's files in its card root's dir, so planRestart's write-artifact needs a `from`.
//   - src/policy/gate.ts: #outArtifacts, for a done handoff on a decompose in a revision round, reads delta.json in
//     place of cards.json and runs checkDelta with the gate's validator, then deltaRefusal over the spec's card
//     pipelines (ruling: refused in the decompose's own turn; the effect's check stays the backstop); G484 in
//     #resultTool for spec-revision, after the rung and notes rules.
//
// Rules pinned:
//   CD1 checkDelta accepts { kept, revised, cancelled, added }, all four lists present, and returns it as a CardDelta
//       (deps and after kept). [§2 3h; engine.ts CardDelta; card-writer.md's delta.json]
//   CD2 checkDelta refuses, naming the failure: not an object; a list missing; an unknown key; a root that is not a
//       positive integer; a revised item without root or card or with an unknown key; a card that is not a citation
//       list in the mod's schema; a card whose first group does not cite one file of the writer's dir whole (G475,
//       naming `revised <i>` / `added <i>`); a card the validator refuses; added deps not roots; after not earlier
//       added indices; more than max_cards revised plus added cards (G592, the reason naming count and cap); an added
//       card whose dep is a root the same delta cancels (ruling). Never throws.
//   CD3 G591: a root named twice across kept, revised and cancelled (or twice in one list) is refused.
//   DE1 No delta is delivered outside a revision round's phase 'delta': the first spawn and a round still in
//       phase 'cards' queue no deliver-delta. [routing.ts complete(); §0]
//   DE2 After check-cards accepts in a revision round with cards spawned, with no delta event sent by anyone: the
//       latest done decompose's delta.json is applied whole: kept untouched, cancelled cancelled, the revised card
//       restarted (snapshot-reset, a fresh tests node) with its card citing a copy of revised-<root>.md in its own
//       root's artifact dir, the added card spawned with deps on its existing roots and its card citing a copy of
//       added-0.md in its own root's dir; the round 'spent'; one deliver-delta effect row, done. Removing the
//       writer's dir afterwards changes no card. [§3 3h; G483; G476]
//   DE3 The delta comes from the latest done decompose: after a check-cards send-back, the first decompose's
//       delta.json (cancelling a card) is ignored. [§2 3h "from: <latest done decompose>"]
//   DE4 Refusals (G483): delta.json missing; not JSON; a symlink (to a valid delta); over ARTIFACT_MAX_BYTES; a revised
//       card's first group citing a worktree file (G475); a cancelled card that integrated between the handoff and
//       the check (deltaRefusal: the plan's remaining case); an added card's or a revised card's file swapped for a
//       symlink out (3d's copy rules; refused before any restart, card 2's dir holding no copy). Each: one open
//       escalation on the decompose, its trigger carrying the deliver-delta op, rung 'judge', its error naming the
//       cause where it names one; no card pipeline created, cancelled or restarted; phase still 'delta'; no byte of
//       the link's target under <tasks>.
//   DE5 The way out (ruling): after a refusal, the judge rung's send-back to decompose re-runs it in a revision round
//       (phase 'cards', the rung's notes on the new decompose); its fixed delta then delivers. The rung's accept
//       re-issues the effect, and a delta.json fixed in place then delivers; refused again, it escalates at rung user.
//   G594 A reviser's `revised` file is copied into the task that holds it (proposed here; 3d's bug class): the scope
//       change's re-approval node's `spec` artifact cites a copy in that node's own artifact dir, and a clarification's
//       revised card a copy in the card root's dir, so the next first turn can deliver it (dirs.ts delivers only from
//       the sender's own dir). Today both cite the rung task's dir. [§4 Revisions; §4a In; G476's reasoning]
//   D-G1 Gate (§3 3h "3c's handoff check runs checkDelta"): a done handoff on a decompose whose spec root is in a
//       revision round (notes.revision.phase 'cards') with card pipelines spawned is allowed with a valid delta.json
//       and no cards.json; denied gate.out-artifact, naming delta.json, when delta.json is absent (a valid cards.json
//       does not count), unparsable, or fails checkDelta (a card's first group a worktree file).
//   D-G2 G593: phase 'cards' with no card spawned yet is a first decompose (complete() spawns from cards.json and
//       spends the round), so cards.json is checked as today; no revision notes, likewise.
//   D-G3 (ruling): in a round, deltaRefusal at the handoff: cancelling an integrated (closed) card, or naming another
//       spec's root, is denied gate.out-artifact in the decompose's own turn. delta.json a symlink, or over
//       ARTIFACT_MAX_BYTES, is denied as unreadable.
//   R-G1 G484 (ruled): a reqs-change spec-revision on an @escalation rung needs a non-empty `revised` citing at least
//       one file in the reviser's own artifact dir; absent, empty, only worktree files, or another task's dir →
//       gate.citations naming revised. A clarification's `revised` is checked when present (only worktree files or
//       another task's dir → denied), never required (absent → allowed). Control: a file in its own dir → allowed. This supersedes
//       test/policy/gate.test.ts:1144's allow (a spec-revision with no revised): that assertion must gain a revised.
//       delta.ts clarification()'s `revised === undefined` branch stays: a user's fleet_answer on a revision has no gate.
//
// G595 (accepted, in 3h): check-cards' view of delta.json in a round is pinned in first-turn.test.ts (RV4).
// Review try 1 (rulings): D-G4 in a round a cards.json beside delta.json is denied ("remove cards.json; this round's
//   output is delta.json"), so check-cards and deliver-delta see one output; DE6 deliverDelta takes the engine's
//   policy.max_cards (a 25-card delta under max_cards 30 delivers); DE4 adds an added card depending on a card an
//   earlier delta cancelled (deltaRefusal); RS1 a rung's generic send-back carries its notes to the target.
// Note for 3l: the scripted backend's verdict schema (scripted.ts) needs `revised`.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, SEED_BUDGET_MS } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import type { FakePorts } from '../helpers/fake-ports.ts';
import { answer, step, type Harness } from '../helpers/drain.ts';
import { latest, one, req, row, verdict } from './harness-4d.ts';
import { agentType, call, makeCtx, policyTree } from '../policy/ctx.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { AgentType, FleetConfig } from '../../src/config/types.ts';
import type { CitationGroup, TaskId } from '../../src/domain.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { FleetPorts } from '../../src/ports/fleet-ports.ts';
import { ARTIFACT_MAX_BYTES, DiskArtifacts, artifactDir } from '../../src/ports/artifacts.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import { PolicyGate, type AttemptRef, type GateEvent } from '../../src/policy/gate.ts';
import type { ToolCall } from '../../src/policy/evaluate.ts';
import * as cards from '../../src/templates/cards.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { TemplateEngine } from '../../src/templates/engine.ts';

const SECRET = 'SECRET-DELTA-3h-41c9';
const ADD = 'export function add(a, b) {\n  return a + b;\n}\n';
const TEXT = {
  card: (i: number): string => `# Card ${i}: part ${i}\nAcceptance: part ${i} works\n`,
  revised: '# Card 2, revised: sub handles negatives\n',
  added: '# Added: mul(a, b)\nAcceptance: mul(2, 3) === 6\n',
  spec2: '# Spec v2: also mul\n',
  cardV2: '# Card 1 v2: clarified\n',
};

// ---- CD: checkDelta (pure) ------------------------------------------------------------------------------------------

type CheckDelta = (v: unknown, validate: cards.GroupsValidate, o: { artifactDir: string; maxCards: number }) =>
  { ok: true; delta: unknown } | { ok: false; reason: string };
/** Today cards.ts has no checkDelta: every CD test fails with this message rather than a load error for the file. */
function checkDelta(): CheckDelta {
  const f = (cards as unknown as { checkDelta?: CheckDelta }).checkDelta;
  assert.equal(typeof f, 'function', 'cards.ts exports checkDelta (3h)');
  return f as CheckDelta;
}

const ART = '/state/tasks/7/artifacts';
const okValidate: cards.GroupsValidate = (g) =>
  g.some((x) => x.citations.some((c) => c.path.includes('BAD'))) ? { ok: false, reason: 'BAD cited' } : { ok: true };
const cardGroups = (file: string, more: CitationGroup[] = [{ header: 'Touches', citations: [{ path: 'src/a.ts', lines: [[1, 1]] }] }]): CitationGroup[] =>
  [{ header: 'The card', citations: [{ path: path.join(ART, file) }] }, ...more];
const validDelta = (): Record<string, unknown> => ({
  kept: [11],
  revised: [{ root: 12, card: cardGroups('revised-12.md') }],
  cancelled: [13],
  added: [{ card: cardGroups('added-0.md'), deps: [11] }, { card: cardGroups('added-1.md'), deps: [], after: [0] }],
});
const O = { artifactDir: ART, maxCards: 20 };

function refused(v: unknown, re?: RegExp, o = O): string {
  const r = checkDelta()(v, okValidate, o);
  assert.equal(r.ok, false, `refused: ${JSON.stringify(v)?.slice(0, 200)}`);
  const reason = (r as { reason: string }).reason;
  assert.ok(typeof reason === 'string' && reason.length > 0 && reason.length <= cards.REASON_MAX);
  if (re) assert.match(reason, re);
  return reason;
}
const edit = (f: (d: Record<string, any>) => void): Record<string, unknown> => { const d = validDelta(); f(d); return d; };   // eslint-disable-line @typescript-eslint/no-explicit-any

describe('CD1–CD3: checkDelta', () => {
  it('CD1: a valid delta is returned as the CardDelta', () => {
    const r = checkDelta()(validDelta(), okValidate, O);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual((r as { delta: unknown }).delta, validDelta());
  });

  it('CD1: empty lists are allowed (a kept-only delta)', () => {
    assert.equal(checkDelta()({ kept: [11], revised: [], cancelled: [], added: [] }, okValidate, O).ok, true);
  });

  const rows: { what: string; v: unknown; re?: RegExp; o?: typeof O }[] = [
    { what: 'missing (unreadable)', v: undefined },
    { what: 'a list (cards.json\'s form)', v: [{ input: cardGroups('card-0.md') }] },
    { what: 'a string', v: 'delta' },
    ...(['kept', 'revised', 'cancelled', 'added'] as const).map((k) => ({ what: `no ${k}`, v: edit((d) => { delete d[k]; }), re: new RegExp(k) })),
    { what: 'an unknown key', v: edit((d) => { d.extra = []; }), re: /extra/ },
    { what: 'kept holds a string root', v: edit((d) => { d.kept = ['11']; }), re: /kept/ },
    { what: 'cancelled holds a fraction', v: edit((d) => { d.cancelled = [1.5]; }), re: /cancelled/ },
    { what: 'cancelled holds 0', v: edit((d) => { d.cancelled = [0]; }), re: /cancelled/ },
    { what: 'a revised item without root', v: edit((d) => { delete d.revised[0].root; }), re: /revised/ },
    { what: 'a revised item without card', v: edit((d) => { delete d.revised[0].card; }), re: /revised/ },
    { what: 'a revised item with an unknown key', v: edit((d) => { d.revised[0].why = 'x'; }), re: /revised/ },
    { what: 'a revised card that is an empty list', v: edit((d) => { d.revised[0].card = []; }), re: /revised\D{0,8}0\b/ },
    { what: 'a revised card citation with an unknown key', v: edit((d) => { d.revised[0].card[0].citations[0].rev = 'x'; }), re: /revised\D{0,8}0\b/ },
    { what: 'a revised card whose first group is a worktree file (G475)', v: edit((d) => { d.revised[0].card = [{ header: 'Card', citations: [{ path: 'src/a.ts' }] }]; }), re: /revised\D{0,8}0\b/ },
    { what: 'an added card whose first group cites its file by lines (G475)', v: edit((d) => { d.added[1].card[0].citations[0].lines = [[1, 1]]; }), re: /added\D{0,8}1\b/ },
    { what: 'an added card whose first group is outside the writer\'s dir (G475)', v: edit((d) => { d.added[0].card[0].citations[0].path = '/state/tasks/8/artifacts/added-0.md'; }), re: /added\D{0,8}0\b/ },
    { what: 'a revised card the validator refuses', v: edit((d) => { d.revised[0].card.push({ header: 'More', citations: [{ path: 'src/BAD.ts' }] }); }), re: /revised\D{0,8}0\b/ },
    { what: 'an added card whose dep is a root the same delta cancels', v: edit((d) => { d.added[0].deps = [13]; }), re: /13/ },
    { what: 'an added card the validator refuses', v: edit((d) => { d.added[1].card.push({ header: 'More', citations: [{ path: 'src/BAD.ts' }] }); }), re: /added\D{0,8}1\b/ },
    { what: 'added deps not roots', v: edit((d) => { d.added[0].deps = ['c1']; }), re: /added\D{0,8}0\b/ },
    { what: 'added after naming itself', v: edit((d) => { d.added[1].after = [1]; }), re: /added\D{0,8}1\b/ },
    { what: 'added after naming a later item', v: edit((d) => { d.added[0].after = [1]; }), re: /added\D{0,8}0\b/ },
    { what: 'an added item with an unknown key', v: edit((d) => { d.added[0].input = []; }), re: /added/ },
    { what: 'G592: revised plus added over max_cards', v: validDelta(), o: { ...O, maxCards: 2 }, re: /^(?=.*\b3\b)(?=.*\b2\b)/s },
    { what: 'CD3 (G591): a root both kept and cancelled', v: edit((d) => { d.cancelled = [11]; }), re: /11/ },
    { what: 'CD3 (G591): a root both revised and cancelled', v: edit((d) => { d.cancelled = [12]; }), re: /12/ },
    { what: 'CD3 (G591): a root revised twice', v: edit((d) => { d.revised.push({ root: 12, card: cardGroups('revised-12b.md') }); }), re: /12/ },
    { what: 'CD3 (G591): a root kept twice', v: edit((d) => { d.kept = [11, 11]; }), re: /11/ },
    { what: 'CD3 (G591): a root both kept and revised', v: edit((d) => { d.kept = [11, 12]; }), re: /12/ },
    { what: 'CD3 (G591): a root cancelled twice', v: edit((d) => { d.cancelled = [13, 13]; }), re: /13/ },
  ];
  for (const r of rows) it(`CD2: refused: ${r.what}`, () => { refused(r.v, r.re, r.o); });

  it('G592 control: revised plus added at exactly max_cards passes', () => {
    assert.equal(checkDelta()(validDelta(), okValidate, { ...O, maxCards: 3 }).ok, true);
  });

  it('CD2: never throws, whatever the value', () => {
    const hostile = [null, 0, Object.create(null), { kept: null, revised: null, cancelled: null, added: null },
      { kept: [], revised: [null], cancelled: [], added: [7] },
      new Proxy({}, { get() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); } })];
    for (const v of hostile) assert.doesNotThrow(() => { assert.equal(checkDelta()(v, okValidate, O).ok, false); });
  });
});

// ---- DE: the delta's emitter, on the engine with FleetPorts and DiskArtifacts ----------------------------------------

interface World {
  base: string; p: Paths; store: Store; disk: DiskArtifacts; engine: TemplateEngine; h: Harness; wt: string; cfg: FleetConfig;
  resets: { root: TaskId; to: string }[];
}

/** spawn-cards.test.ts's world, plus a git sub-port that commits and resets without a repo (recording resets). */
function world(): World {
  const base = tmpDir('fleetd-delta-emit-');
  const p = paths({ stateDir: path.join(base, 'state'), configDir: path.join(base, 'config'), socket: path.join(base, 'run', 's.sock') });
  const store = memoryStore(new FakeClock(T0));
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, []);
  const disk = new DiskArtifacts({ store, paths: p });
  const resets: World['resets'] = [];
  const git = {
    commitGate: async (): Promise<{ commit: string }> => ({ commit: 'c0ffee' }),
    snapshotAndReset: async (root: TaskId, to: string): Promise<void> => { resets.push({ root, to }); },
    ownsRef: (): boolean => false,
  };
  const ports = Object.assign(new FleetPorts({ store, paths: p, artifacts: disk, git }), {
    setArtifact: (task: TaskId, name: string, value: unknown): void => disk.writeArtifact(store.tasks.get(task) as TaskRow, name, value),
  });
  const engine = new TemplateEngine({ store, config: () => cfg, ports, clock: new FakeClock(T0), steering: () => false });
  const wt = path.join(base, 'wt');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', 'add.mjs'), ADD);
  return { base, p, store, disk, engine, h: { engine, store, ports: ports as unknown as FakePorts }, wt, cfg, resets };
}

const CODE: CitationGroup = { header: 'Code it touches', citations: [{ path: 'src/add.mjs', lines: [[1, 2]] }] };
const cardOf = (w: World, root: TaskId): CitationGroup[] => w.disk.readArtifact(row(w.store, root), 'card') as CitationGroup[];
const kids = (w: World, spec: TaskId): TaskId[] => [...w.store.tasks.children(spec)].sort((a, b) => a - b);
const under = (p: string, dir: string): boolean => path.resolve(p).startsWith(dir + path.sep);
const phase = (w: World, spec: TaskId): unknown => (row(w.store, spec).notes as { revision?: { phase?: string } } | null)?.revision?.phase;
const ticks = async (n = 5): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const deliverRows = (w: World): { op: { op: string; task?: number; spec?: number; from?: number }; state: string }[] =>
  (w.store.db.prepare('SELECT op, state FROM effects ORDER BY id').all() as { op: string; state: string }[])
    .map((r) => ({ op: JSON.parse(r.op), state: r.state })).filter((r) => r.op.op === 'deliver-delta');

/** Every regular file under dir whose bytes contain s. */
function holding(dir: string, s: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map((r) => path.join(dir, r))
    .filter((f) => fs.lstatSync(f).isFile() && fs.readFileSync(f, 'utf8').includes(s));
}

/** A task handed off done with no declared artifact stored by the harness (drain's step would write a cards.json). */
async function handOff(w: World, task: TaskId, cites: CitationGroup[]): Promise<void> {
  w.engine.promote();
  assert.equal(row(w.store, task).state, 'ready', `task ${task} is ready`);
  const c = w.engine.claim(task);
  await w.engine.handle({ kind: 'started', task, attempt: c.attempt });
  await w.engine.handle({ kind: 'handoff', task, outcome: 'done', summary: 'the delta', citations: cites });
}

/** spec-like with three independent cards, each citing its card-<i>.md (copied into its root by 3d). */
async function threeCards(w: World): Promise<{ spec: TaskId; c1: TaskId; c2: TaskId; c3: TaskId }> {
  const spec = w.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
  await step(w.h, one(w.store, spec, 'draft').id, { outcome: 'done' });
  w.engine.promote();
  await answer(w.h, one(w.store, spec, 'approve').id, { user: 'accept' });
  w.engine.promote();
  const dec = one(w.store, spec, 'decompose');
  const dir = artifactDir(w.p, dec.id);
  fs.mkdirSync(dir, { recursive: true });
  const list = [1, 2, 3].map((i) => {
    fs.writeFileSync(path.join(dir, `card-${i}.md`), TEXT.card(i));
    return { input: [{ header: `Card ${i}`, citations: [{ path: path.join(dir, `card-${i}.md`) }] }, CODE] };
  });
  await step(w.h, dec.id, { outcome: 'done', artifacts: { 'cards[]': list } });
  await step(w.h, one(w.store, spec, 'check-cards').id, { decision: 'accept' });
  w.engine.promote();
  const [c1, c2, c3] = kids(w, spec);
  assert.ok(c1 !== undefined && c2 !== undefined && c3 !== undefined && kids(w, spec).length === 3, 'three card pipelines');
  return { spec, c1, c2, c3 };
}

/** Card 1's facts blocks; its judge rung (claimed and started) is returned with its artifact dir made. */
async function rungOn(w: World, c1: TaskId): Promise<{ rung: TaskId; dir: string }> {
  await step(w.h, one(w.store, c1, 'facts').id, { outcome: 'blocked' });
  w.engine.promote();
  const rung = one(w.store, c1, '@escalation');
  assert.equal(rung.state, 'ready');
  const c = w.engine.claim(rung.id);
  await w.engine.handle({ kind: 'started', task: rung.id, attempt: c.attempt });
  const dir = artifactDir(w.p, rung.id);
  fs.mkdirSync(dir, { recursive: true });
  return { rung: rung.id, dir };
}

/** A requirements change from card 1's rung, re-approved: the next decompose is ready (phase 'cards'). */
async function toRound(w: World): Promise<{ spec: TaskId; c1: TaskId; c2: TaskId; c3: TaskId; dec: TaskId; dir: string; reviser: string }> {
  const cs = await threeCards(w);
  const r = await rungOn(w, cs.c1);
  const reviser = path.join(r.dir, 'spec-v2.md');
  fs.writeFileSync(reviser, TEXT.spec2);
  await w.engine.handle(verdict(r.rung, 'spec-revision', {
    notes: { kind: 'reqs-change', text: 'also mul' }, revised: [{ header: 'Spec v2', citations: [{ path: reviser }] }],
  }));
  w.engine.promote();
  await answer(w.h, latest(w.store, cs.spec, 'approve').id, { user: 'accept' });
  w.engine.promote();
  assert.equal(phase(w, cs.spec), 'cards', 'the round awaits its cards');
  const dec = latest(w.store, cs.spec, 'decompose').id;
  const dir = artifactDir(w.p, dec);
  fs.mkdirSync(dir, { recursive: true });
  return { ...cs, dec, dir, reviser };
}

/** The card writer's revision output: kept c1, c2 revised, c3 cancelled, one added card depending on c1. */
function layDelta(dir: string, r: { c1: TaskId; c2: TaskId; c3: TaskId }, over: (d: Record<string, unknown>) => void = () => undefined): string {
  fs.writeFileSync(path.join(dir, `revised-${r.c2}.md`), TEXT.revised);
  fs.writeFileSync(path.join(dir, 'added-0.md'), TEXT.added);
  const d: Record<string, unknown> = {
    kept: [r.c1],
    revised: [{ root: r.c2, card: [{ header: 'Card 2 revised', citations: [{ path: path.join(dir, `revised-${r.c2}.md`) }] }, CODE] }],
    cancelled: [r.c3],
    added: [{ card: [{ header: 'Added: mul', citations: [{ path: path.join(dir, 'added-0.md') }] }, CODE], deps: [r.c1] }],
  };
  over(d);
  const file = path.join(dir, 'delta.json');
  fs.writeFileSync(file, JSON.stringify(d));
  return file;
}
const deltaCite = (file: string): CitationGroup[] => [{ header: 'The delta', citations: [{ path: file }] }];

/** Decompose hands off, check-cards accepts; the effect and its follow-ups settle. */
async function accept(w: World, r: { spec: TaskId; dec: TaskId; dir: string }): Promise<void> {
  await handOff(w, r.dec, deltaCite(path.join(r.dir, 'delta.json')));
  await step(w.h, latest(w.store, r.spec, 'check-cards').id, { decision: 'accept' });
  await ticks();
}

describe('DE1: no delta outside a revision round\'s phase delta', () => {
  it('the first spawn and a round still in phase cards queue no deliver-delta', async () => {
    const w = world();
    const r = await toRound(w);
    assert.deepEqual(deliverRows(w), [], 'none at the first spawn, the requirements change or the re-approval');
    layDelta(r.dir, r);
    await handOff(w, r.dec, deltaCite(path.join(r.dir, 'delta.json')));
    assert.equal(phase(w, r.spec), 'cards');
    assert.deepEqual(deliverRows(w), [], 'none at the decompose handoff');
  });
});

describe('DE2: the delta applied from delta.json after check-cards accepts', () => {
  it('kept, cancelled, revised (restarted, card copied) and added (spawned, card copied); round spent; effect done', async () => {
    const w = world();
    const r = await toRound(w);
    layDelta(r.dir, r);
    const c1Card = cardOf(w, r.c1);
    await accept(w, r);

    const rows = deliverRows(w);
    assert.equal(rows.length, 1, `one deliver-delta effect (today none: nothing emits the delta event), got ${JSON.stringify(rows)}`);
    assert.equal(rows[0]!.state, 'done');
    assert.equal(rows[0]!.op.spec, r.spec);
    assert.equal(rows[0]!.op.from, r.dec, 'from: the latest done decompose');
    assert.equal(rows[0]!.op.task, r.dec, 'task: the decompose holding the delta (ruling)');
    assert.equal(phase(w, r.spec), 'spent');

    assert.equal(w.store.pipelines.get(r.c1)?.state, 'open', 'kept');
    assert.deepEqual(cardOf(w, r.c1), c1Card, 'kept: its card untouched');
    assert.equal(w.store.pipelines.get(r.c3)?.state, 'cancelled', 'cancelled');

    assert.ok(w.resets.some((x) => x.root === r.c2), 'the revised card was snapshotted and reset');
    const tests = w.store.tasks.byRoot(r.c2).filter((t) => t.node === 'tests').at(-1);
    assert.ok(tests !== undefined && tests.state !== 'cancelled', 'a fresh tests node on the revised card');
    const rev = cardOf(w, r.c2);
    assert.ok(under(rev[0]!.citations[0]!.path, artifactDir(w.p, r.c2)), `the revised card cites its own root's copy: ${rev[0]!.citations[0]!.path}`);
    assert.equal(fs.readFileSync(rev[0]!.citations[0]!.path, 'utf8'), TEXT.revised);
    assert.deepEqual(rev[1], CODE, 'its worktree citation kept');

    const added = kids(w, r.spec).filter((k) => ![r.c1, r.c2, r.c3].includes(k));
    assert.equal(added.length, 1, 'one added card pipeline');
    const a = added[0]!;
    const ac = cardOf(w, a);
    assert.ok(under(ac[0]!.citations[0]!.path, artifactDir(w.p, a)), `the added card cites its own root's copy: ${ac[0]!.citations[0]!.path}`);
    assert.equal(fs.readFileSync(ac[0]!.citations[0]!.path, 'utf8'), TEXT.added);
    assert.deepEqual(w.store.tasks.deps(one(w.store, a, 'facts').id), [r.c1], 'the added card waits on its existing dep');

    fs.rmSync(r.dir, { recursive: true });
    assert.equal(fs.readFileSync(cardOf(w, r.c2)[0]!.citations[0]!.path, 'utf8'), TEXT.revised);
    assert.equal(fs.readFileSync(cardOf(w, a)[0]!.citations[0]!.path, 'utf8'), TEXT.added);
  });
});

describe('DE3: the latest done decompose\'s delta', () => {
  it('after a send-back, the first decompose\'s delta.json is not the one applied', async () => {
    const w = world();
    const r = await toRound(w);
    layDelta(r.dir, r);   // cancels c3
    await handOff(w, r.dec, deltaCite(path.join(r.dir, 'delta.json')));
    await step(w.h, latest(w.store, r.spec, 'check-cards').id, { decision: 'send-back', target: 'decompose', notes: 'keep card 3' });
    const dec2 = latest(w.store, r.spec, 'decompose').id;
    assert.notEqual(dec2, r.dec);
    const dir2 = artifactDir(w.p, dec2);
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(path.join(dir2, 'delta.json'), JSON.stringify({ kept: [r.c1, r.c2, r.c3], revised: [], cancelled: [], added: [] }));
    await accept(w, { spec: r.spec, dec: dec2, dir: dir2 });
    assert.equal(deliverRows(w).at(-1)?.op.from, dec2);
    assert.equal(phase(w, r.spec), 'spent', 'the second delta was applied');
    assert.equal(w.store.pipelines.get(r.c3)?.state, 'open', 'card 3 kept: the first delta was not applied');
    assert.equal(kids(w, r.spec).length, 3, 'nothing added');
  });
});

describe('DE4: a refused delta escalates delta-invalid at the judge rung and changes nothing', () => {
  type Row = { what: string; make: (w: World, r: Awaited<ReturnType<typeof toRound>>) => void; names?: (w: World, r: Awaited<ReturnType<typeof toRound>>) => string };
  const refusedRows: Row[] = [
    { what: 'delta.json missing', make: (_w, r) => { layDelta(r.dir, r); fs.rmSync(path.join(r.dir, 'delta.json')); } },
    { what: 'delta.json not JSON', make: (_w, r) => { layDelta(r.dir, r); fs.writeFileSync(path.join(r.dir, 'delta.json'), '{"kept": ['); } },
    { what: 'delta.json a symlink to a valid delta', make: (w, r) => {
      const real = layDelta(r.dir, r);
      const out = path.join(w.base, 'delta-elsewhere.json');
      fs.renameSync(real, out);
      fs.symlinkSync(out, real);
    } },
    { what: 'delta.json over ARTIFACT_MAX_BYTES', make: (_w, r) => {
      const f = layDelta(r.dir, r);
      fs.writeFileSync(f, `${fs.readFileSync(f, 'utf8')}${' '.repeat(ARTIFACT_MAX_BYTES)}`);
    } },
    { what: 'a revised card\'s first group cites a worktree file (G475)', make: (_w, r) => {
      layDelta(r.dir, r, (d) => { (d.revised as { card: CitationGroup[] }[])[0]!.card = [CODE]; });
    } },
    { what: 'a cancelled card integrated between the handoff and the check (deltaRefusal)', make: (w, r) => {
      layDelta(r.dir, r);
      w.store.pipelines.close(r.c3, 'closed');
    }, names: (_w, r) => String(r.c3) },
    { what: 'an added card depending on a card an earlier delta cancelled (deltaRefusal)', make: (w, r) => {
      layDelta(r.dir, r, (d) => { d.cancelled = []; d.kept = [r.c1]; (d.added as { deps: TaskId[] }[])[0]!.deps = [r.c3]; });
      w.store.pipelines.close(r.c3, 'cancelled');
    }, names: (_w, r) => String(r.c3) },
    { what: 'an added card\'s file swapped for a symlink out', make: (w, r) => {
      layDelta(r.dir, r);
      const out = path.join(w.base, 'outside.txt');
      fs.writeFileSync(out, `${SECRET}\n`);
      fs.rmSync(path.join(r.dir, 'added-0.md'));
      fs.symlinkSync(out, path.join(r.dir, 'added-0.md'));
    }, names: (_w, r) => path.join(r.dir, 'added-0.md') },
    { what: 'a revised card\'s file swapped for a symlink out (refused before any restart)', make: (w, r) => {
      layDelta(r.dir, r);
      const out = path.join(w.base, 'outside.txt');
      fs.writeFileSync(out, `${SECRET}\n`);
      fs.rmSync(path.join(r.dir, `revised-${r.c2}.md`));
      fs.symlinkSync(out, path.join(r.dir, `revised-${r.c2}.md`));
    }, names: (_w, r) => path.join(r.dir, `revised-${r.c2}.md`) },
  ];
  for (const x of refusedRows) {
    it(`${x.what}`, async () => {
      const w = world();
      const r = await toRound(w);
      x.make(w, r);
      const before = { c3: w.store.pipelines.get(r.c3)?.state, c2: w.store.tasks.byRoot(r.c2).length, kids: kids(w, r.spec) };
      await accept(w, r);
      const open = invalid(w, r.dec);
      assert.equal(open.length, 1, `one open escalation on the decompose carrying the deliver-delta op, got ${open.length}`);
      assert.equal(open[0]!.rung, 'judge');
      const reason = errorOf(open[0]!.trigger);
      assert.ok(typeof reason === 'string' && reason.length > 0, 'a reason');
      if (x.names) assert.ok(reason.includes(x.names(w, r)), `the reason names ${x.names(w, r)}: ${reason}`);
      assert.equal(phase(w, r.spec), 'delta', 'the round still awaits its delta');
      assert.deepEqual(kids(w, r.spec), before.kids, 'no card pipeline added');
      assert.equal(w.store.pipelines.get(r.c3)?.state, before.c3, 'card 3 unchanged');
      assert.equal(w.store.tasks.byRoot(r.c2).length, before.c2, 'card 2 not restarted');
      assert.ok(!w.resets.some((y) => y.root === r.c2), 'no reset');
      assert.deepEqual(holding(w.p.tasks, SECRET), [], 'no copy of the link\'s target');
      assert.deepEqual(holding(artifactDir(w.p, r.c2), TEXT.revised), [], 'card 2\'s dir holds no copy of its revised card');
    });
  }
});

/** The decompose's open escalations whose trigger carries the deliver-delta op (ruling: effect trigger on the decompose). */
const invalid = (w: World, dec: TaskId) => w.store.escalations.open(dec)
  .filter((e) => (e.trigger as { op?: { op?: string } } | null)?.op?.op === 'deliver-delta');
/** The refusal's text: the effect trigger's `error` (or a `reason`). */
const errorOf = (t: unknown): unknown => (t as { error?: unknown; reason?: unknown }).error ?? (t as { reason?: unknown }).reason;

/** The judge rung over the decompose's refusal, claimed and started. */
async function deltaRung(w: World, spec: TaskId): Promise<TaskId> {
  w.engine.promote();
  const rung = w.store.tasks.byRoot(spec).filter((t) => t.node === '@escalation').at(-1);
  assert.ok(rung !== undefined && rung.state === 'ready', `a ready judge rung on the spec, got ${rung?.state}`);
  const c = w.engine.claim(rung.id);
  await w.engine.handle({ kind: 'started', task: rung.id, attempt: c.attempt });
  return rung.id;
}

describe('DE5: the way out of a refused delta (ruling)', () => {
  it('the rung sends back to decompose: a new decompose in the round, with the notes; its fixed delta delivers', async () => {
    const w = world();
    const r = await toRound(w);
    layDelta(r.dir, r);
    fs.writeFileSync(path.join(r.dir, 'delta.json'), '{"kept": [');
    await accept(w, r);
    assert.equal(invalid(w, r.dec).length, 1, 'refused (DE4)');
    const rung = await deltaRung(w, r.spec);
    await w.engine.handle(verdict(rung, 'send-back', { target: 'decompose', notes: 'FIX-THE-DELTA: delta.json is not JSON' }));
    w.engine.promote();
    const dec2 = latest(w.store, r.spec, 'decompose');
    assert.notEqual(dec2.id, r.dec, 'decompose re-runs');
    assert.equal(dec2.state, 'ready');
    assert.ok(JSON.stringify(dec2.notes).includes('FIX-THE-DELTA'), 'with the rung\'s notes');
    assert.equal(phase(w, r.spec), 'cards', 'the round is back at its cards');
    assert.deepEqual(invalid(w, r.dec), [], 'the escalation is settled');
    const dir2 = artifactDir(w.p, dec2.id);
    fs.mkdirSync(dir2, { recursive: true });
    layDelta(dir2, r);
    await accept(w, { spec: r.spec, dec: dec2.id, dir: dir2 });
    assert.equal(phase(w, r.spec), 'spent', 'delivered');
    assert.equal(w.store.pipelines.get(r.c3)?.state, 'cancelled');
    assert.equal(deliverRows(w).at(-1)?.op.from, dec2.id);
  });

  it('the rung accepts: the effect is re-issued and a delta.json fixed in place delivers', async () => {
    const w = world();
    const r = await toRound(w);
    layDelta(r.dir, r);
    fs.rmSync(path.join(r.dir, 'delta.json'));
    await accept(w, r);
    assert.equal(invalid(w, r.dec).length, 1, 'refused: missing');
    layDelta(r.dir, r);
    const rung = await deltaRung(w, r.spec);
    await w.engine.handle(verdict(rung, 'accept'));
    await ticks();
    assert.equal(phase(w, r.spec), 'spent', 'delivered on the re-issue');
    assert.equal(w.store.pipelines.get(r.c3)?.state, 'cancelled');
  });

  it('the rung accepts, the same delta is refused again: the repeat escalates straight to the user rung (ruling)', async () => {
    const w = world();
    const r = await toRound(w);
    layDelta(r.dir, r);
    fs.rmSync(path.join(r.dir, 'delta.json'));
    await accept(w, r);
    assert.equal(invalid(w, r.dec)[0]?.rung, 'judge', 'the first refusal lands on the judge');
    const rung = await deltaRung(w, r.spec);
    await w.engine.handle(verdict(rung, 'accept'));
    await ticks();
    const open = invalid(w, r.dec);
    assert.equal(open.length, 1, 'one open escalation for the repeat');
    assert.equal(open[0]!.rung, 'user', 'the repeat skips the judge');
    assert.equal(phase(w, r.spec), 'delta');
  });
});

describe('DE6: deliverDelta takes the engine\'s policy.max_cards (review ruling)', () => {
  it('a 25-card delta under max_cards 30 delivers', async () => {
    const w = world();
    w.cfg.policy.max_cards = 30;
    const r = await toRound(w);
    layDelta(r.dir, r, (d) => { d.added = Array.from({ length: 25 }, (_, i) => ({ card: [{ header: `Added ${i}`, citations: [{ path: path.join(r.dir, 'added-0.md') }] }, CODE] })); });
    await accept(w, r);
    assert.deepEqual(invalid(w, r.dec), [], 'not refused');
    assert.equal(phase(w, r.spec), 'spent');
    assert.equal(kids(w, r.spec).length, 3 + 25);
  });
});

describe('RS1: a rung\'s send-back carries its notes to the target (review nit)', () => {
  it('the appended facts task holds the rung\'s notes', async () => {
    const w = world();
    const cs = await threeCards(w);
    const r = await rungOn(w, cs.c1);
    await w.engine.handle(verdict(r.rung, 'send-back', { target: 'facts', notes: 'RS1-NOTES: cite the parser' }));
    const facts = latest(w.store, cs.c1, 'facts');
    assert.ok(JSON.stringify(facts.notes).includes('RS1-NOTES'), JSON.stringify(facts.notes));
  });
});

describe('G594: a reviser\'s revised file is copied into the task that holds it', () => {
  it('requirements change: the re-approval node\'s spec cites a copy in its own artifact dir', async () => {
    const w = world();
    const r = await toRound(w);
    const approve = latest(w.store, r.spec, 'approve');
    const spec = w.disk.readArtifact(approve, 'spec') as CitationGroup[];
    const cited = spec[0]!.citations[0]!.path;
    assert.ok(under(cited, artifactDir(w.p, approve.id)), `the approve node holds its own copy, not ${cited}`);
    assert.equal(fs.readFileSync(cited, 'utf8'), TEXT.spec2);
    fs.rmSync(r.reviser);
    assert.equal(fs.readFileSync(cited, 'utf8'), TEXT.spec2, 'the reviser\'s dir no longer matters');
  });

  it('clarification with a revised card: the card root\'s card cites a copy in its own artifact dir', async () => {
    const w = world();
    const cs = await threeCards(w);
    const r = await rungOn(w, cs.c1);
    const file = path.join(r.dir, 'card-1-v2.md');
    fs.writeFileSync(file, TEXT.cardV2);
    await w.engine.handle(verdict(r.rung, 'spec-revision', {
      notes: { kind: 'clarification', text: 'wording' }, revised: [{ header: 'Card 1 v2', citations: [{ path: file }] }, CODE],
    }));
    await ticks();
    const card = cardOf(w, cs.c1);
    const cited = card[0]!.citations[0]!.path;
    assert.ok(under(cited, artifactDir(w.p, cs.c1)), `the card root holds its own copy, not ${cited}`);
    assert.equal(fs.readFileSync(cited, 'utf8'), TEXT.cardV2);
    assert.deepEqual(card[1], CODE);
  });
});

// ---- D-G, R-G: the gate (plan §3 3h; G484) ---------------------------------------------------------------------------

interface G { store: Store; cfg: FleetConfig; gate: PolicyGate; root: string }
let g: G;
const t = policyTree();                              // the worktree: src/a.ts (one line)
const judge = agentType('judge');
const cardWriter: AgentType = { ...agentType('producer'), name: 'card-writer', tools: [...agentType('producer').tools, 'Write', 'Edit'] };
const reviserType: AgentType = { ...judge, tools: [...judge.tools, 'Write'] };
const P = (name: string): string => `mcp__fleet__${name}`;
const WT_GROUP: CitationGroup = { header: 'Touches', citations: [{ path: 'src/a.ts', lines: [[1, 1]] }] };

function gateSetup(): G {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, []);
  const tree = fsTreeView(t.worktree, 'rev1');
  const engine = { events: [] as GateEvent[], async handle(ev: GateEvent) { this.events.push(ev); } };
  const gate = new PolicyGate({ store, config: () => cfg, clock, engine, citations: createCitationValidator(), tree: () => tree });
  return { store, cfg, gate, root: fs.realpathSync(tmpDir('fleetd-delta-gate-')) };
}

const insert = (root: TaskId, node: string, fn: 'produce' | 'check' | 'spawn', state: 'running' | 'done', type: AgentType | null, seq: number, out: string[] = []): TaskId =>
  g.store.tasks.insert({
    template: 'spec-like', node, fn, root, seq, state, out_artifacts: out,
    performer: type ? { kind: 'agent', type: type.name } : null, agent_type: type?.name ?? null,
    max_attempts: 2, budget_active_ms: SEED_BUDGET_MS, created_by: 'test',
  } as never);

function refOf(task: TaskId, type: AgentType): AttemptRef & { art: string } {
  const attempt = g.store.attempts.start({ task, endpoint: 'anthropic', model: 'opus', account: 'owner', agent_type_def: type, template_def: {} });
  const art = path.join(g.root, 'tasks', String(task), 'artifacts');
  fs.mkdirSync(art, { recursive: true });
  const ctx = makeCtx(type, { taskId: task });
  return { task, attempt, ctx: { ...ctx, task: { ...ctx.task, artifactDir: art } }, art };
}

/** A running decompose on a spec-like root: `phase` on the root's revision record, `spawned` a card pipeline under its spawn. */
function seedDecompose(o: { phase?: 'cards' | 'reapproval'; spawned: boolean; qa?: TaskId[] }): AttemptRef & { art: string; card: TaskId } {
  const spec = seedPipeline(g.store, { account: 'owner', template: 'spec-like' });
  g.store.db.prepare('UPDATE pipelines SET template_def = ? WHERE root = ?').run(JSON.stringify(g.cfg.templates.get('spec-like')), spec);
  if (o.phase) g.store.tasks.update(spec, { notes: { revision: { phase: o.phase, carry_snapshot: false, ...(o.qa ? { qa: o.qa } : {}) } } });
  const spawn = insert(spec, 'spawn-cards', 'spawn', 'done', null, 5);
  const card = o.spawned ? seedPipeline(g.store, { account: 'owner', template: 'software-like', parent_task: spawn }) : -1;
  return { ...refOf(insert(spec, 'decompose', 'produce', 'running', cardWriter, 9, ['cards[]']), cardWriter), card };
}

/** A valid cards.json and a valid delta.json (revising and adding one card each), with their card files. */
function layBoth(art: string, card: TaskId): void {
  for (const f of ['card-0.md', 'revised-1.md', 'added-0.md']) fs.writeFileSync(path.join(art, f), `# ${f}\n`);
  const first = (f: string): CitationGroup => ({ header: 'The card', citations: [{ path: path.join(art, f) }] });
  fs.writeFileSync(path.join(art, 'cards.json'), JSON.stringify([{ input: [first('card-0.md'), WT_GROUP] }]));
  fs.writeFileSync(path.join(art, 'delta.json'), JSON.stringify({
    kept: [], revised: [{ root: card, card: [first('revised-1.md'), WT_GROUP] }], cancelled: [], added: [{ card: [first('added-0.md')] }],
  }));
}

const gcheck = (ref: AttemptRef, c: ToolCall) => g.gate.check(ref, c, { signal: new AbortController().signal, callId: 'toolu_x' });
const done = (ref: { art: string }, file: string): ToolCall =>
  call(P('fleet_handoff'), { outcome: 'done', summary: 'the delta', citations: [{ header: 'The output', citations: [{ path: path.join(ref.art, file) }] }] });

async function gDenied(ref: AttemptRef, c: ToolCall, rule: string, re: RegExp): Promise<void> {
  const r = await gcheck(ref, c);
  assert.equal(r.allow, false, `denied: ${JSON.stringify(r)}`);
  assert.equal((r as { rule?: string }).rule, rule, JSON.stringify(r));
  assert.match((r as { reason: string }).reason, re);
  const rows = g.store.attempts.toolCalls(ref.attempt);
  assert.equal(rows.at(-1)!.verdict, 'deny');
  assert.equal(rows.at(-1)!.rule, rule);
}
async function gAllowed(ref: AttemptRef, c: ToolCall): Promise<void> {
  const r = await gcheck(ref, c);
  assert.equal(r.allow, true, `allowed: ${JSON.stringify(r)}`);
}

describe('D-G1, D-G2: the decompose handoff in a revision round checks delta.json', () => {
  beforeEach(() => { g = gateSetup(); });
  afterEach(() => g.store.close());

  it('D-G1: a valid delta.json and no cards.json → allowed', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true });
    layBoth(ref.art, ref.card);
    fs.rmSync(path.join(ref.art, 'cards.json'));
    await gAllowed(ref, done(ref, 'delta.json'));
  });

  it('D-G1: no delta.json → denied naming it; a valid cards.json does not count', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true });
    layBoth(ref.art, ref.card);
    fs.rmSync(path.join(ref.art, 'delta.json'));
    await gDenied(ref, done(ref, 'cards.json'), 'gate.out-artifact', /delta\.json/);
  });

  it('D-G1: delta.json not JSON → denied naming it', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true });
    layBoth(ref.art, ref.card);
    fs.writeFileSync(path.join(ref.art, 'delta.json'), '{"kept": [');
    await gDenied(ref, done(ref, 'cards.json'), 'gate.out-artifact', /delta\.json/);
  });

  it('D-G1: a revised card whose first group is a worktree file (G475) → denied naming delta.json and the card', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true });
    layBoth(ref.art, ref.card);
    fs.writeFileSync(path.join(ref.art, 'delta.json'), JSON.stringify({ kept: [], revised: [{ root: ref.card, card: [WT_GROUP] }], cancelled: [], added: [] }));
    await gDenied(ref, done(ref, 'revised-1.md'), 'gate.out-artifact', /delta\.json[\s\S]*revised\D{0,8}0\b/);
  });

  it('D-G3: cancelling an integrated (closed) card → denied in-turn, naming it', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true });
    layBoth(ref.art, ref.card);
    g.store.pipelines.close(ref.card, 'closed');
    fs.writeFileSync(path.join(ref.art, 'delta.json'), JSON.stringify({ kept: [], revised: [], cancelled: [ref.card], added: [] }));
    await gDenied(ref, done(ref, 'delta.json'), 'gate.out-artifact', new RegExp(`\\b${ref.card}\\b`));
  });

  it('D-G3: naming another spec\'s root → denied in-turn, naming it', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true });
    const other = seedDecompose({ phase: 'cards', spawned: true });
    layBoth(ref.art, ref.card);
    fs.writeFileSync(path.join(ref.art, 'delta.json'), JSON.stringify({ kept: [ref.card, other.card], revised: [], cancelled: [], added: [] }));
    await gDenied(ref, done(ref, 'delta.json'), 'gate.out-artifact', new RegExp(`\\b${other.card}\\b`));
    fs.writeFileSync(path.join(ref.art, 'delta.json'), JSON.stringify({ kept: [ref.card], revised: [], cancelled: [], added: [] }));
    fs.rmSync(path.join(ref.art, 'cards.json'));   // D-G4
    await gAllowed(ref, done(ref, 'delta.json'));
  });

  it('G81 (owner, 2026-11-15): triage\'s defects.json: [] or a valid list allowed; malformed or missing denied, fixably', async () => {
    const qa = seedPipeline(g.store, { account: 'owner', template: 'qa-like' });
    const ref = refOf(insert(qa, 'triage', 'produce', 'running', cardWriter, 4, ['defects[]']), cardWriter);
    fs.writeFileSync(path.join(ref.art, 'run.md'), '# the QA run\n');
    const write = (v: unknown): void => fs.writeFileSync(path.join(ref.art, 'defects.json'), JSON.stringify(v));
    // The old handoff: the kept defects as citations only, no defects.json.
    await gDenied(ref, done(ref, 'run.md'), 'gate.out-artifact', /defects\.json[\s\S]*write it there as a JSON list/);
    write([]);
    await gAllowed(ref, done(ref, 'defects.json'));
    write([{ description: 'crash on empty input', citations: [{ header: 'The run', citations: [{ path: path.join(ref.art, 'run.md') }] }] }]);
    await gAllowed(ref, done(ref, 'defects.json'));
    for (const [bad, re] of [[{ description: 'x' }, /not a JSON list/], [[{ description: '', citations: [] }], /defect 0: needs a non-empty description/],
      [[{ description: 'x', citations: [] }], /defect 0: .*citations/], [[{ description: 'x', citations: [WT_GROUP], severity: 1 }], /unknown key "severity"/],
      [[{ description: 'x'.repeat(301), citations: [WT_GROUP] }], /over 300 characters/]] as [unknown, RegExp][]) {
      write(bad);
      await gDenied(ref, done(ref, 'defects.json'), 'gate.out-artifact', re);
    }
    await gDenied(ref, done(ref, 'defects.json'), 'gate.out-artifact', /Write it as \[\{ "description"/);
  });

  it('G81: in a QA defect round a delta adding no card → denied; one adding a card → allowed', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true, qa: [999] });
    layBoth(ref.art, ref.card);
    fs.rmSync(path.join(ref.art, 'cards.json'));
    g.store.pipelines.close(ref.card, 'closed');
    fs.writeFileSync(path.join(ref.art, 'delta.json'), JSON.stringify({ kept: [ref.card], revised: [], cancelled: [], added: [] }));
    await gDenied(ref, done(ref, 'delta.json'), 'gate.out-artifact', /QA defect round/);
    fs.writeFileSync(path.join(ref.art, 'delta.json'), JSON.stringify({ kept: [ref.card], revised: [], cancelled: [],
      added: [{ card: [{ header: 'The card', citations: [{ path: path.join(ref.art, 'added-0.md') }] }] }] }));
    await gAllowed(ref, done(ref, 'delta.json'));
  });

  it('D-G3: delta.json a symlink to a valid delta, or over ARTIFACT_MAX_BYTES → denied naming it', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true });
    layBoth(ref.art, ref.card);
    const real = path.join(ref.art, 'delta.json');
    const out = path.join(g.root, 'delta-elsewhere.json');
    fs.renameSync(real, out);
    fs.symlinkSync(out, real);
    await gDenied(ref, done(ref, 'cards.json'), 'gate.out-artifact', /delta\.json/);
    fs.rmSync(real);
    fs.writeFileSync(real, `${fs.readFileSync(out, 'utf8')}${' '.repeat(ARTIFACT_MAX_BYTES)}`);
    await gDenied(ref, done(ref, 'cards.json'), 'gate.out-artifact', /delta\.json/);
  });

  it('D-G4 (review ruling): a valid delta.json with a cards.json beside it → denied: remove cards.json', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: true });
    layBoth(ref.art, ref.card);
    await gDenied(ref, done(ref, 'delta.json'), 'gate.out-artifact', /remove cards\.json[\s\S]*delta\.json/);
    fs.rmSync(path.join(ref.art, 'cards.json'));
    await gAllowed(ref, done(ref, 'delta.json'));
  });

  it('D-G2 (G593): phase cards with no card spawned yet → cards.json checked as today', async () => {
    const ref = seedDecompose({ phase: 'cards', spawned: false });
    layBoth(ref.art, ref.card);
    fs.rmSync(path.join(ref.art, 'delta.json'));
    await gAllowed(ref, done(ref, 'cards.json'));
    const bad = seedDecompose({ phase: 'cards', spawned: false });
    layBoth(bad.art, bad.card);
    fs.rmSync(path.join(bad.art, 'cards.json'));
    await gDenied(bad, done(bad, 'delta.json'), 'gate.out-artifact', /cards/);
  });

  it('D-G2: no revision record → cards.json checked as today, delta.json ignored', async () => {
    const ref = seedDecompose({ spawned: true });
    layBoth(ref.art, ref.card);
    fs.writeFileSync(path.join(ref.art, 'delta.json'), 'junk');
    await gAllowed(ref, done(ref, 'cards.json'));
  });
});

describe('R-G1 (G484): a spec-revision needs a revised file in the reviser\'s own artifact dir', () => {
  beforeEach(() => { g = gateSetup(); });
  afterEach(() => g.store.close());

  function seedRung(): AttemptRef & { art: string; other: string } {
    const root = seedPipeline(g.store, { account: 'owner', template: 'software-like' });
    const rung = insert(root, '@escalation', 'check', 'running', reviserType, 4);
    const ref = refOf(rung, reviserType);
    fs.writeFileSync(path.join(ref.art, 'spec-v2.md'), '# spec v2\n');
    const other = path.join(g.root, 'tasks', '999', 'artifacts');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'spec-v2.md'), '# not mine\n');
    return { ...ref, other };
  }
  const rev = (revised: unknown, kind = 'reqs-change'): ToolCall => call(P('fleet_verdict'), {
    decision: 'spec-revision', notes: { kind, text: 'acceptance 2 changes' }, citations: [],
    ...(revised === undefined ? {} : { revised }),
  });

  it('reqs-change: absent or empty → gate.citations naming revised', async () => {
    const ref = seedRung();
    await gDenied(ref, rev(undefined), 'gate.citations', /revised/);
    await gDenied(ref, rev([]), 'gate.citations', /revised/);
  });
  it('clarification: absent → allowed (checked when present, never required)', async () => {
    const ref = seedRung();
    await gAllowed(ref, rev(undefined, 'clarification'));
  });
  for (const kind of ['reqs-change', 'clarification']) {
    it(`${kind}: worktree-only or another task's file → gate.citations naming revised`, async () => {
      const ref = seedRung();
      await gDenied(ref, rev([WT_GROUP], kind), 'gate.citations', /revised/);
      await gDenied(ref, rev([{ header: 'Spec v2', citations: [{ path: path.join(ref.other, 'spec-v2.md') }] }], kind), 'gate.citations', /revised/);
    });
    it(`${kind}: control: its own file, whole, plus a worktree group → allowed`, async () => {
      const ref = seedRung();
      await gAllowed(ref, rev([{ header: 'Spec v2', citations: [{ path: path.join(ref.art, 'spec-v2.md') }] }, WT_GROUP], kind));
    });
  }
});
