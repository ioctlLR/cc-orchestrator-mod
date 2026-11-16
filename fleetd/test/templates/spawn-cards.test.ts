// 3d: cards at the spawn (STEP-3-PLAN §3 3d, §2 3d, §0 "A card's citations of the card writer's files would be
// dropped", §6 G476, G521; DESIGN §4 Templates "Nodes declare named artifacts", §4a "In", "Project files are read in
// the worktree", §5 lever 3, §10). The port's copy rules are pinned in test/ports/artifacts-from.test.ts (AF1–AF8);
// this file pins the engine's side on a real DiskArtifacts (FleetPorts' default artifacts sub-port) under a temp dir.
//
// Seam:
//   - src/templates/ports.ts: Ports.writeArtifact(task, name, value, key?, o?: { from?: TaskId }) (§2 3d).
//   - src/templates/plan.ts: the `write-artifact` op gains `from?: TaskId`; engine.ts #spawn (via #createPipeline's
//     input write) passes the spawn's list holder (the latest done task declaring `over`, as #entryFacts finds it).
//   - G528 (accepted 2026-11-05; the seam the plan's §2 lacked): the copy refusal must be found at the spawn's entry, inside
//     its transaction, because the escalation the plan asks for (§3 3d: "the spawn escalates as a `spawn-input`
//     failure naming the file (the existing G34 path)") is planEntry's in-transaction escalate, before any child
//     exists; a writeArtifact that throws after the commit only settles its effect 'failed' (#issueSync) and leaves
//     a child whose first node starts with no card. So the artifacts port gains a read-only query the engine calls
//     from #entryFacts for each item (suggested: `copyRefusal(from: TaskRow, value: unknown): string | undefined`,
//     lstat / open O_NOFOLLOW|O_NONBLOCK / fstat each artifact-dir citation, no copy), and its reason becomes the
//     items' error. writeArtifact's own refusal stays the second line (AF3). FakePorts answers the query `undefined`.
//     This file builds the engine on FleetPorts, so whatever query DiskArtifacts adds is reached without naming it.
//     G528's second half: a copy that fails after the commit (the card writer's file swapped between the check and
//     the copy) must not leave the card's first node started without its card (SC6; the mechanism is not pinned).
//   - G521 (ruling 2026-11-05): the engine passes the account, `chooseType(candidates, task, { account })`, and
//     HaikuChooser uses it when the task's pipeline row is missing (that chooser change is part of 3d).
//
// Rules pinned:
//   SC1 After check-cards accepts and the spawn runs, each child root's `card` artifact cites its card file in that
//       root's own artifact dir (holding the writer's bytes), its worktree citation unchanged, header and note kept;
//       the dependent card's first node depends on the earlier card's root (as today). The card writer's dir changed
//       or removed after the spawn changes nothing. [§3 3d; G476]
//   SC2 The first turn of each card's first node (today's buildFirstTurn) delivers its own card-<n>.md into its
//       exchange dir from the card root, with nothing undelivered and the other card's text absent. [§3 3d's test;
//       first-turn.ts: an input's artifact-dir citations are delivered with the holder as sender]
//   SC3 A card file the copy rules refuse (a symlink out, a FIFO, a missing file, one over EXCHANGE_MAX_BYTES, a path
//       holding a NUL, two files over G530's per-value byte cap together, naming the second) makes
//       the spawn task `escalated` with trigger { kind: 'spawn-input', over: 'cards[]', reason naming the file }, no
//       child pipeline is created, no copy of a refused target lands under <tasks>, and promote() does not throw.
//       [§3 3d; G34; G528; G530]
//   SC4 The implicit spec parent's single card is unchanged: its input is the chat's, written as given, nothing
//       copied. [§3 3d "the implicit spec parent's single card (engine.ts:781) is unchanged"]
//   SC5 G521: a card spawned inside handle() (a revision round's delta adds a card, §4 Revisions) whose first node
//       has a two-candidate local_equivalent under steering gets a real choice on its pipeline's account: the
//       HaikuChooser (3i, a stubbed call) gets the account and makes its call (calls.length === 1, account 'owner'),
//       and the node runs as its reply. The port stub forwards every argument (`...rest`), so the ruled third
//       argument reaches the chooser; a fix that defers the choice until after the commit also passes (the test
//       promotes and awaits prepareClaim before it looks). Today the choice is made in #commitWithChoices on a row
//       cloned from the rolled-back transaction, so the chooser finds no pipeline and takes the first candidate.
//   SC6 G528's second line: the card writer's card-1.md swapped for a symlink out just before the copy of card 1
//       (inside writeArtifact with `from`, after the entry check passed) leaves card 1's root with no card.json, its
//       facts neither ready, assigned nor running, and an open escalation somewhere in the spec's tree naming the
//       file. Control: without the swap, card 1's facts is ready.
//
// Not pinned here: the delta's added and revised cards' copies (3h's deliver-delta, G483, "copies card files as 3d
// does"). G529's layout is pinned in artifacts-from.test.ts (AF1); here only "under the card root's artifact dir".

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import type { FakePorts } from '../helpers/fake-ports.ts';
import { answer, drain, step, type Harness } from '../helpers/drain.ts';
import {
  group, latest, one, req, row, run, setup, specWithCards, trigger, verdict, type H,
} from './harness-4d.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { AgentType, FleetConfig } from '../../src/config/types.ts';
import type { CitationGroup, TaskId } from '../../src/domain.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { FleetPorts } from '../../src/ports/fleet-ports.ts';
import { DiskArtifacts, artifactDir, artifactFile } from '../../src/ports/artifacts.ts';
import { HaikuChooser } from '../../src/ports/haiku-chooser.ts';
import type { HaikuDeps, HaikuInput, HaikuResult } from '../../src/anthropic/haiku.ts';
import { buildFirstTurn } from '../../src/exchange/first-turn.ts';
import { ensureExchangeDir, EXCHANGE_MAX_BYTES } from '../../src/exchange/dirs.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { TemplateEngine } from '../../src/templates/engine.ts';

const SECRET = 'SECRET-SPAWN-3d-77ab';
const CARD_TEXT = ['# Card 1: add sub(a, b)\nAcceptance: sub(3, 1) === 2\n', '# Card 2: add mul(a, b)\nAcceptance: mul(2, 3) === 6\n'];
const ADD = 'export function add(a, b) {\n  return a + b;\n}\n// end\n';

interface World {
  base: string; p: Paths; store: Store; disk: DiskArtifacts; engine: TemplateEngine; h: Harness; wt: string; cfg: FleetConfig;
  /** Called by the ports' writeArtifact just before it delegates, when the call carries `o.from` (SC6). */
  onFromWrite?: (task: TaskRow, from: TaskId) => void;
}

/** The basic config tree, an engine on FleetPorts (DiskArtifacts under a temp state dir) and a worktree. Inside a test. */
function world(): World {
  const base = tmpDir('fleetd-spawn-cards-');
  const p = paths({ stateDir: path.join(base, 'state'), configDir: path.join(base, 'config'), socket: path.join(base, 'run', 's.sock') });
  const store = memoryStore(new FakeClock(T0));
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, []);
  const disk = new DiskArtifacts({ store, paths: p });
  // drain's fillArtifacts stores a node's declared outputs through setArtifact: here, on disk (the worker's dir).
  const ports = Object.assign(new FleetPorts({ store, paths: p, artifacts: disk }), {
    setArtifact: (task: TaskId, name: string, value: unknown): void => disk.writeArtifact(store.tasks.get(task) as TaskRow, name, value),
  });
  const engine = new TemplateEngine({ store, config: () => cfg, ports, clock: new FakeClock(T0), steering: () => false });
  const wt = path.join(base, 'wt');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', 'add.mjs'), ADD);
  const w: World = { base, p, store, disk, engine, h: { engine, store, ports: ports as unknown as FakePorts }, wt, cfg };
  const orig = ports.writeArtifact.bind(ports) as (...a: unknown[]) => void;
  ports.writeArtifact = (task: TaskRow, name: string, value: unknown, key?: number, o?: { from?: TaskId }): void => {
    if (o?.from !== undefined) w.onFromWrite?.(task, o.from);
    orig(task, name, value, key, o);
  };
  return w;
}

/**
 * cards.json's items: card n's first group cites its first file in the writer's dir whole (G475), then a worktree
 * file; further files of the same card (an array entry) are cited in a last group.
 */
function items(dir: string, files: (string | string[])[]): unknown[] {
  return files.map((entry, i) => ({
    input: [
      { header: `Card ${i + 1}`, citations: [{ path: path.join(dir, [entry].flat()[0]!), note: 'the card text' }] },
      { header: 'Code it touches', citations: [{ path: 'src/add.mjs', lines: [[1, 3]], note: 'add lives here' }] },
      ...([entry].flat().length > 1 ? [{ header: 'More', citations: [entry].flat().slice(1).map((f) => ({ path: path.join(dir, f) })) }] : []),
    ],
    ...(i > 0 ? { deps: [i - 1] } : {}),
  }));
}

/**
 * spec-like walked to its spawn: draft, approve, decompose (its artifact dir prepared by `prepare`, its cards[] the
 * items over `files`), check-cards accepts, then a promote enters the spawn. Returns the spec root and the decompose task.
 */
async function toSpawn(w: World, files: (string | string[])[], prepare: (dir: string) => void | Promise<void>): Promise<{ spec: TaskId; dec: TaskRow; dir: string }> {
  const spec = w.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
  await step(w.h, one(w.store, spec, 'draft').id, { outcome: 'done' });
  w.engine.promote();
  await answer(w.h, one(w.store, spec, 'approve').id, { user: 'accept' });
  w.engine.promote();
  const dec = one(w.store, spec, 'decompose');
  const dir = artifactDir(w.p, dec.id);
  fs.mkdirSync(dir, { recursive: true });
  await prepare(dir);
  await step(w.h, dec.id, { outcome: 'done', artifacts: { 'cards[]': items(dir, files) } });
  await step(w.h, one(w.store, spec, 'check-cards').id, { decision: 'accept' });
  w.engine.promote();
  return { spec, dec, dir };
}

const writeCards = (dir: string): void => {
  fs.writeFileSync(path.join(dir, 'card-1.md'), CARD_TEXT[0]!);
  fs.writeFileSync(path.join(dir, 'card-2.md'), CARD_TEXT[1]!);
};

const kids = (w: World, spec: TaskId): TaskId[] => [...w.store.tasks.children(spec)].sort((a, b) => a - b);
const cardOf = (w: World, root: TaskId): CitationGroup[] => w.disk.readArtifact(row(w.store, root), 'card') as CitationGroup[];
const under = (p: string, dir: string): boolean => path.resolve(p).startsWith(dir + path.sep);

/** Every regular file under dir whose bytes contain s. */
function holding(dir: string, s: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map((r) => path.join(dir, r))
    .filter((f) => fs.lstatSync(f).isFile() && fs.readFileSync(f, 'utf8').includes(s));
}

describe('cards at the spawn (3d; G476)', () => {
  it('SC1: each card root cites its own copy of its card file; worktree citations kept; deps as today; the writer\'s dir no longer matters', async () => {
    const w = world();
    const { spec, dir } = await toSpawn(w, ['card-1.md', 'card-2.md'], writeCards);
    const spawnTask = one(w.store, spec, 'spawn-cards');
    assert.equal(spawnTask.state, 'done', 'the spawn ran');
    const [c1, c2] = kids(w, spec);
    assert.ok(c1 !== undefined && c2 !== undefined && kids(w, spec).length === 2);
    for (const [i, c] of [c1, c2].entries()) {
      const groups = cardOf(w, c);
      const own = artifactDir(w.p, c);
      const cited = groups[0]!.citations[0]!;
      assert.ok(under(cited.path, own), `card ${i + 1} cites a file in its own root's artifact dir, not ${cited.path}`);
      assert.equal(fs.readFileSync(cited.path, 'utf8'), CARD_TEXT[i]);
      assert.deepEqual(groups, [
        { header: `Card ${i + 1}`, citations: [{ path: cited.path, note: 'the card text' }] },
        { header: 'Code it touches', citations: [{ path: 'src/add.mjs', lines: [[1, 3]], note: 'add lives here' }] },
      ]);
    }
    assert.deepEqual(w.store.tasks.deps(one(w.store, c2, 'facts').id), [c1], 'card 2 waits on card 1 (deps kept)');
    fs.writeFileSync(path.join(dir, 'card-1.md'), 'CHANGED AFTER THE SPAWN\n');
    fs.rmSync(path.join(dir, 'card-2.md'));
    assert.equal(fs.readFileSync(cardOf(w, c1)[0]!.citations[0]!.path, 'utf8'), CARD_TEXT[0]);
    assert.equal(fs.readFileSync(cardOf(w, c2)[0]!.citations[0]!.path, 'utf8'), CARD_TEXT[1]);
  });

  it('SC2: each card\'s first turn delivers its own card file from the card root, nothing undelivered', async () => {
    const w = world();
    const { spec, dir } = await toSpawn(w, ['card-1.md', 'card-2.md'], writeCards);
    fs.rmSync(dir, { recursive: true });   // the writer's dir gone: delivery must not depend on it
    const deps = {
      paths: w.p, store: w.store, engine: w.engine, artifacts: w.disk, citations: createCitationValidator(),
      current: () => fsTreeView(w.wt, 'rev-1'),
    };
    for (const [i, c] of kids(w, spec).entries()) {
      const facts = one(w.store, c, 'facts');
      const attempt = w.store.attempts.start({ task: facts.id, endpoint: 'local', model: 'm', account: 'owner', agent_type_def: {}, template_def: {} });
      const exch = ensureExchangeDir(w.p, facts.id, attempt, 1);
      const t = await buildFirstTurn(deps, { task: facts.id, attempt, worktree: w.wt, exchangeDir: exch });
      assert.deepEqual(t.undelivered, [], `card ${i + 1}: nothing undelivered`);
      const delivered = t.groups.flatMap((g) => g.citations).filter((x) => path.isAbsolute(x.path));
      assert.equal(delivered.length, 1, `card ${i + 1}: one delivered file`);
      assert.ok(under(delivered[0]!.path, path.join(exch, String(c))), `delivered with the card root (${c}) as sender: ${delivered[0]!.path}`);
      assert.equal(fs.readFileSync(delivered[0]!.path, 'utf8'), CARD_TEXT[i]);
      assert.deepEqual(holding(exch, CARD_TEXT[1 - i]!.split('\n')[0]!), [], `card ${i + 1}: the other card's text is not delivered`);
      assert.ok(t.groups.some((g) => g.citations.some((x) => x.path === 'src/add.mjs')), 'the worktree citation is cited as is');
    }
  });

  type Row = { what: string; make: (dir: string, w: World) => void | Promise<void>; files?: (string | string[])[]; named?: string };
  const refused: Row[] = [
    { what: 'a symlink out', make: (dir, w) => {
      const out = path.join(w.base, 'outside.txt');
      fs.writeFileSync(out, `${SECRET}\n`);
      fs.symlinkSync(out, path.join(dir, 'card-2.md'));
    } },
    { what: 'a FIFO', make: async (dir) => {
      const mk = await new Promise<number | null>((r) => spawn('mkfifo', [path.join(dir, 'card-2.md')]).on('close', r));
      assert.equal(mk, 0, 'mkfifo');
    } },
    { what: 'a missing file', make: () => undefined },
    { what: 'a file over EXCHANGE_MAX_BYTES', make: (dir) => {
      fs.writeFileSync(path.join(dir, 'card-2.md'), SECRET);
      fs.truncateSync(path.join(dir, 'card-2.md'), EXCHANGE_MAX_BYTES + 1);
    } },
    { what: 'a path holding a NUL', files: ['card-1.md', 'card-2.md\u0000.txt'], named: 'card-2.md', make: () => undefined },
    { what: 'two files over the value\'s byte cap together (G530)', files: ['card-1.md', ['card-2.md', 'card-2b.md']],
      named: 'card-2b.md', make: (dir) => {
        for (const n of ['card-2.md', 'card-2b.md']) {
          fs.writeFileSync(path.join(dir, n), SECRET);
          fs.truncateSync(path.join(dir, n), EXCHANGE_MAX_BYTES / 2 + 1);
        }
      } },
  ];
  for (const r of refused) {
    it(`SC3: card 2's file is ${r.what}: the spawn escalates spawn-input naming it, no child is created`, { timeout: 10_000 }, async () => {
      const w = world();
      const { spec, dir } = await toSpawn(w, r.files ?? ['card-1.md', 'card-2.md'], async (d) => {
        fs.writeFileSync(path.join(d, 'card-1.md'), CARD_TEXT[0]!);
        await r.make(d, w);
      });
      const s = one(w.store, spec, 'spawn-cards');
      assert.equal(s.state, 'escalated', `the spawn is escalated, not ${s.state}`);
      const tr = trigger(s);
      assert.equal(tr.kind, 'spawn-input');
      assert.equal(tr.over, 'cards[]');
      const named = r.named ?? path.join(dir, 'card-2.md');
      assert.ok(String(tr.reason).includes(named), `the reason names ${named}: ${String(tr.reason)}`);
      assert.deepEqual(kids(w, spec), [], 'no child pipeline');
      assert.doesNotThrow(() => w.engine.promote(), 'a later promote does not throw');
      assert.deepEqual(holding(w.p.tasks, SECRET).filter((f) => !f.startsWith(dir + path.sep)), [], 'no copy of the refused file');
    });
  }

  it('SC4: the implicit spec parent\'s card is the chat\'s input, written as given, nothing copied', async () => {
    const w = world();
    const input: CitationGroup[] = [{ header: 'the card', citations: [{ path: 'src/add.mjs', lines: [[1, 2]] }] }];
    const root = w.engine.assign(req({ template: 'software-like', input }));
    assert.deepEqual(cardOf(w, root), input);
    assert.deepEqual(fs.readdirSync(artifactDir(w.p, root)), ['card.json']);
    const s = w.engine.assign(req({ template: 'software-like', input: 'the brief' }));
    assert.equal(w.disk.readArtifact(row(w.store, s), 'card'), 'the brief');
  });

  for (const swap of [true, false]) {
    it(`SC6: ${swap ? 'card-1.md swapped for a link out between the entry check and the copy: card 1 does not start without its card'
      : 'control: no swap, card 1\'s facts is ready'}`, async () => {
      const w = world();
      const out = path.join(w.base, 'outside.txt');
      fs.writeFileSync(out, `${SECRET}\n`);
      let swapped = false;
      if (swap) {
        w.onFromWrite = (_task, from) => {
          if (swapped) return;
          swapped = true;
          const f = path.join(artifactDir(w.p, from), 'card-1.md');
          fs.rmSync(f);
          fs.symlinkSync(out, f);
        };
      }
      const { spec, dir } = await toSpawn(w, ['card-1.md', 'card-2.md'], writeCards);
      assert.doesNotThrow(() => w.engine.promote());
      const c1 = kids(w, spec)[0];
      assert.ok(c1 !== undefined, 'card 1\'s pipeline was spawned (the entry check passed)');
      const facts = w.store.tasks.byRoot(c1).filter((t) => t.node === 'facts');
      if (!swap) {
        assert.equal(facts[0]?.state, 'ready', 'control: card 1\'s facts is ready');
        assert.ok(fs.existsSync(artifactFile(w.p, c1, 'card')));
        return;
      }
      assert.ok(swapped, 'the copy of card 1 was attempted through writeArtifact with from');
      assert.equal(fs.existsSync(artifactFile(w.p, c1, 'card')), false, 'card 1\'s root has no card.json');
      for (const t of facts) assert.ok(!['ready', 'assigned', 'running'].includes(t.state), `card 1's facts is ${t.state}`);
      const tree = [spec, ...kids(w, spec)].flatMap((r) => w.store.tasks.byRoot(r));
      const named = tree.flatMap((t) => w.store.escalations.open(t.id))
        .filter((e) => JSON.stringify(e.trigger).includes(path.join(dir, 'card-1.md')));
      assert.ok(named.length > 0, 'an open escalation in the spec\'s tree names the file');
      assert.deepEqual(holding(w.p.tasks, SECRET), [], 'no copy of the link\'s target');
    });
  }
});

// ---- 3d review rulings (2026-11-05): the card root's post-commit escalation --------------------
//   SC7 a send-back on it is refused, naming accept and escalate as the choices; the escalation stays open.
//   SC8 the judge's accept re-issues the write; the same failure again lands straight on the user rung.
//   SC9 the escalation's own transaction throwing leaves the effect row pending (no escalation, nothing settled
//       failed); resumeEffects retries it, and the retry's failure escalates.

/** SC6's swap; `breakEscalation` makes the next escalations.create after the swap throw once. Returns card 1's root. */
async function swapped(w: World, breakEscalation = false): Promise<{ c1: TaskId; file: string }> {
  const out = path.join(w.base, 'outside.txt');
  fs.writeFileSync(out, `${SECRET}\n`);
  let swappedOnce = false;
  w.onFromWrite = (_task, from) => {
    if (swappedOnce) return;
    swappedOnce = true;
    const f = path.join(artifactDir(w.p, from), 'card-1.md');
    fs.rmSync(f);
    fs.symlinkSync(out, f);
    if (!breakEscalation) return;
    const create = w.store.escalations.create.bind(w.store.escalations);
    w.store.escalations.create = (e) => {
      w.store.escalations.create = create;
      throw new Error('injected: the escalation transaction fails');
    };
  };
  const { spec, dir } = await toSpawn(w, ['card-1.md', 'card-2.md'], writeCards);
  const c1 = kids(w, spec)[0];
  assert.ok(c1 !== undefined);
  return { c1, file: path.join(dir, 'card-1.md') };
}

/** Card 1 root's open escalations naming the file. */
const naming = (w: World, c1: TaskId, file: string) =>
  w.store.escalations.open(c1).filter((e) => JSON.stringify(e.trigger).includes(file));

/** The open judge rung node on card 1's root, claimed and started. */
async function startRung(w: World, c1: TaskId): Promise<TaskId> {
  w.engine.promote();
  const rung = one(w.store, c1, '@escalation');
  assert.equal(rung.state, 'ready', 'the judge rung is not held');
  const c = w.engine.claim(rung.id);
  await w.engine.handle({ kind: 'started', task: rung.id, attempt: c.attempt });
  return rung.id;
}

const factsState = (w: World, c1: TaskId): string | undefined => w.store.tasks.byRoot(c1).find((t) => t.node === 'facts')?.state;

describe('the card root\'s post-commit escalation (3d review rulings)', () => {
  it('SC7: a send-back is refused, naming accept and escalate; the escalation stays open', async () => {
    const w = world();
    const { c1, file } = await swapped(w);
    const rung = await startRung(w, c1);
    await assert.rejects(w.engine.handle(verdict(rung, 'send-back', { target: 'facts' })), /accept .*or escalate/);
    assert.equal(naming(w, c1, file).length, 1, 'still open');
    assert.equal(factsState(w, c1), 'queued', 'card 1\'s facts still held');
  });

  it('SC8: the judge accepts, the same copy fails again: straight to the user rung', async () => {
    const w = world();
    const { c1, file } = await swapped(w);
    assert.equal(naming(w, c1, file)[0]?.rung, 'judge', 'the first failure lands on the judge');
    const rung = await startRung(w, c1);
    await w.engine.handle(verdict(rung, 'accept'));
    const open = naming(w, c1, file);
    assert.equal(open.length, 1);
    assert.equal(open[0]!.rung, 'user', 'the repeat skips the judge');
    w.engine.promote();
    assert.equal(factsState(w, c1), 'queued', 'card 1\'s facts still held');
  });

  it('SC9: the escalation transaction throws: the effect stays pending, resumeEffects retries it', async () => {
    const w = world();
    const { c1, file } = await swapped(w, true);
    const writes = () => w.store.effects.byTask(c1).filter((e) => e.op.op === 'write-artifact');
    assert.deepEqual(writes().map((e) => e.state), ['pending'], 'left pending, not settled failed');
    assert.deepEqual(naming(w, c1, file), [], 'nothing escalated');
    assert.equal(factsState(w, c1), 'queued', 'card 1\'s facts held by the pending write');
    await w.engine.resumeEffects();
    assert.deepEqual(writes().map((e) => e.state), ['failed']);
    assert.equal(naming(w, c1, file).length, 1, 'the retry\'s failure escalates');
    assert.equal(factsState(w, c1), 'queued');
  });
});

// ---- G521 -------------------------------------------------------------------------------------

const ok = (text: string): HaikuResult => ({ ok: true, text, usage: [] });

describe('G521: a spawn-time type choice in handle() sees its pipeline', () => {
  it('SC5: a delta\'s added card under steering: the chooser is called on the pipeline\'s account and its reply runs', async () => {
    const h: H = setup();
    const { specRoot: spec, cards: [c1] } = await specWithCards(h, ['card-1']);
    assert.ok(c1 !== undefined);
    // Card 1's implement blocks; its judge rung returns a requirements change; re-approval, decompose and check-cards accept:
    // the round now awaits its delta (delta.test.ts's revisionRound, one card).
    await drain(h, { implement: [{ outcome: 'blocked' }] }, { defaults: true, only: (t) => t.root === c1 && t.node !== '@escalation' });
    const esc = one(h.store, c1, '@escalation');
    await run(h, esc.id);
    await h.engine.handle(verdict(esc.id, 'spec-revision', { notes: { kind: 'reqs-change', text: 'also mul' }, revised: [group('spec v2')] }));
    h.engine.promote();
    await answer(h, latest(h.store, spec, 'approve').id, { user: 'accept' });
    const dec = latest(h.store, spec, 'decompose').id;
    await step(h, dec, { outcome: 'done' });

    // Steering on only now, so the spec's own fact-gatherer nodes above were not steered.
    const calls: HaikuInput[] = [];
    const chooser = new HaikuChooser({
      call: (async (_d: HaikuDeps, i: HaikuInput): Promise<HaikuResult> => { calls.push(structuredClone(i)); return ok('reviewer'); }) as never,
      deps: {} as HaikuDeps, config: () => h.cfg, store: h.store, meter: { level: () => 0 } as never,
      systemHead: () => 'HEAD', configDir: tmpDir('fleetd-g521-'),
    });
    // Forward every argument: the ruled third argument ({ account }) must reach the chooser.
    h.ports.chooseType = (c: string[], t: TaskRow, ...rest: unknown[]): Promise<string> =>
      (chooser.chooseType as (...a: unknown[]) => Promise<string>).call(chooser, c, t, ...rest);
    (h.cfg.agents.get('fact-gatherer') as AgentType).local_equivalent = ['test-writer', 'reviewer'];
    h.steer.owner = true;

    // 3h: the delta is the decompose's (its delta.json), delivered by the engine within check-cards' accept.
    h.ports.setArtifact(dec, 'delta', { kept: [c1], revised: [], cancelled: [], added: [{ card: [group('card-x')] }] });
    await step(h, latest(h.store, spec, 'check-cards').id, { decision: 'accept' });
    const added = h.store.tasks.children(spec).filter((k) => k !== c1);
    assert.equal(added.length, 1, 'one added card pipeline');
    const facts = one(h.store, added[0]!, 'facts');
    h.engine.promote();
    await h.engine.prepareClaim(facts.id);

    assert.equal(calls.length, 1, 'the chooser made its call (today: none, the row it got has no pipeline)');
    assert.equal(calls[0]?.account, 'owner');
    assert.equal(row(h.store, facts.id).agent_type, 'reviewer');
    assert.deepEqual(row(h.store, facts.id).performer, { kind: 'agent', type: 'reviewer' });
  });
});
