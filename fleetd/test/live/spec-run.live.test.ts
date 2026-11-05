// 3l L2: the spec run, spec writer → approve → card writer → check-cards → the spawn (STEP-3-PLAN §3 3l L2; G474,
// G475, G494, G495, G496, G506, G507, G509, G528, G529). Claude wrote it; the orchestrator runs it, after asking the
// owner once (G494).
//
//   cd fleetd && FLEET_LIVE_ANTHROPIC=1 FLEET_LIVE_TOKEN_FILE=~/.config/fleet/accounts/owner.token PATH=/usr/bin:$PATH \
//     node --import tsx --test test/live/spec-run.live.test.ts
//
// Gating (G470): FLEET_LIVE_ANTHROPIC=1 and FLEET_LIVE_TOKEN_FILE (fed to `fleet token set` on stdin, never argv);
// without them the file skips with the reason. FLEET_CLAUDE_BIN, FLEET_KEEP_EXIT_RUN and the preflight as L1.
//
// Cost (API-equivalent, the plan's table): Opus spec writer, Opus card writer, Opus check-cards: $1.00 to $1.50.
//
// The world: exit-run-world with `anthropic.realConfig`; scripted/ keeps the stack's fact-gatherer.json and judge.json
// (they list facts and judge-tests only, so the spec's draft, decompose and check-cards run on the real engine) and
// adds NO_FABLE: a card pipeline that starts before the cancel lands takes a scripted facts answer, and its local
// nodes get FakeRouter's slow 'not now', so nothing past the spawn spends tokens (G495: "cancelled at the spawn").
// The requirements (G495): "add sub(a, b) and mul(a, b)" to the scratch repo, so the card writer makes two cards or more.
//
// Asserted (G496: structure, never wording):
//   - draft: done, its attempts on 'anthropic' model opus; its `spec` artifact cites a file of its own artifact dir
//     (G474: spec.md, cited whole).
//   - approve: parked needs-approval; the test approves it through the socket's `approve { check }` (G506; acting for
//     the peer's account, approve.ts).
//   - decompose: done on opus; its `cards` artifact is a list of two items or more (cards.json passed 3c's check at
//     the handoff, or the task would not be done).
//   - check-cards: one allowed fleet_verdict per instance, the last accept, on opus; every deny or ask row carries a
//     rule.
//   - the spawn: card pipelines under the spec, as many as the cards; each card root's `card` artifact exists and every
//     citation of a file under the state dir's tasks/ points into that card root's own artifact dir and exists (3d,
//     G476, G529: the card files copied to <art(card root)>/<decompose task>/<rel>).
//   - the cancel of the spec root (G495) ends every pipeline 'cancelled'; no card task has an attempt on 'anthropic'.
//   - SIGTERM; the token in no state file, no /proc/*/cmdline, no fleetd output; failures redacted; USAGE printed.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { killAll, pollUntil, waitExit } from '../daemon/fixtures/proc.ts';
import type { RouterFake } from '../helpers/router-fake.ts';
import { call } from '../helpers/socket-client.ts';
import { removeTree } from '../helpers/tmp.ts';
import { redactingFailures } from '../integration/claude-world.ts';
import {
  assertNoToken, attachAgain, attemptsOfNode, callsOf, isTool, liveAnthropicSkip, liveClaudeBin, liveRouter, NO_FABLE, printUsage, q,
  ranOnEngine, startExitWorld, stopWorld, tasksOf, type ExitWorld,
} from '../integration/exit-run-world.ts';

const SKIP = await liveAnthropicSkip('3l L2 (the spec run)');
if (SKIP) process.stdout.write(`SKIP ${SKIP}\n`);

const REQUIREMENTS = [{
  header: 'The requirements: add sub(a, b) and mul(a, b) to src/add.mjs, each with node --test tests',
  citations: [{ path: 'src/add.mjs', lines: [[1, 3]], note: 'add() is the pattern to follow' }],
}];

let TOKEN = '';
let front: RouterFake | undefined;
let w: ExitWorld | undefined;
after(async () => {
  if (w && w.proc.child.exitCode === null && w.proc.child.signalCode === null) {
    w.proc.child.kill('SIGTERM');
    await waitExit(w.proc, 15_000).catch(() => undefined);
  }
  await killAll();
  await front?.stop();
  if (w && !process.env.FLEET_KEEP_EXIT_RUN) removeTree(w.root);
});

function ok(r: { status: number; json: any; text: string }, what: string): any {
  assert.equal(r.status, 200, `${what}: ${r.status} ${r.text}`);
  assert.equal(r.json?.ok, true, `${what}: ${r.text}`);
  return r.json.data;
}
// fleetd's rule (first-turn.ts): the artifact file, else the holder's handoff citations (spec-writer.md: the spec is
// the handoff citing spec.md).
const artifact = (w: ExitWorld, task: number, name: string): unknown => {
  const f = path.join(w.dirs.state, 'tasks', String(task), 'artifacts', `${name}.json`);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const h = q<{ h: string | null }>(w, 'SELECT handoff AS h FROM tasks WHERE id = ?', task)[0]?.h;
  const cs = (h ? JSON.parse(h) as { citations?: unknown } : undefined)?.citations;
  assert.ok(Array.isArray(cs), `task ${task}: no ${name}.json and no handoff citations: ${h}`);
  return cs;
};
const paths = (groups: unknown): string[] => (groups as { citations: { path: string }[] }[]).flatMap((g) => g.citations.map((c) => c.path));
const onOpus = (w: ExitWorld, root: number, node: string): void => {
  const a = attemptsOfNode(w, root, node);
  assert.ok(a.length >= 1 && a.every((x) => x.endpoint === 'anthropic' && x.model === 'opus' && ranOnEngine(w, x.id)), `${node} on Opus, the real engine: ${JSON.stringify(a)}`);
};

describe('3l L2: the spec run to the spawn (FLEET_LIVE_ANTHROPIC=1)', { skip: SKIP }, () => {
  it('spec writer, approve, card writer, check-cards, the spawn; cancelled there', { timeout: 40 * 60_000 }, () => redactingFailures(() => TOKEN, async () => {
    const r = await liveRouter();
    front = r.front;
    w = await startExitWorld({
      routerUrl: r.front.url, key: r.key, pollMs: 500,
      anthropic: {
        claudeBin: fs.realpathSync(liveClaudeBin()), tokenFile: process.env.FLEET_LIVE_TOKEN_FILE!,
        realConfig: { keepScripted: ['fact-gatherer', 'judge'], scriptedFiles: { 'fable.json': NO_FABLE } }, onToken: (t) => { TOKEN = t; },
      },
    });
    const W = w;
    const spec = ok(await call(W.dirs.socket, 'create_task', { attachment: W.attachment, template: 'spec', input: REQUIREMENTS }), 'create_task').root as number;
    const node = (n: string) => tasksOf(W, spec).filter((t) => t.node === n);
    const noEscalation = (): void => {
      const e = q(W, 'SELECT e.id, e.rung, e.trigger FROM escalations e JOIN tasks t ON t.id = e.task WHERE t.root = ?', spec);
      assert.deepEqual(e, [], `an escalation on the spec: ${JSON.stringify(tasksOf(W, spec))}`);
      // A config fault (backend.ts #configFault: e.g. a tool_result with no hook_callback) kills the attempt and
      // raises a standalone anthropic-line issue; fail at once rather than wait out the poll.
      const line = q(W, "SELECT id, title FROM issues WHERE kind = 'anthropic-line'");
      const claudeLines = W.proc.stderr().split('\n').filter((l) => l.includes('"msg":"claude')).join('\n');
      assert.deepEqual(line, [], `an anthropic-line issue: ${JSON.stringify(tasksOf(W, spec))}\nfleetd's claude lines:\n${claudeLines}`);
    };

    // draft → approve
    const approve = await pollUntil(W.proc, 'approve parked', () => {
      noEscalation();
      return node('approve').find((t) => t.state === 'needs-approval');
    }, 15 * 60_000);
    const draft = node('draft').at(-1)!;
    assert.equal(draft.state, 'done');
    onOpus(W, spec, 'draft');
    const draftArt = path.join(W.dirs.state, 'tasks', String(draft.id), 'artifacts') + path.sep;
    assert.ok(paths(artifact(W, draft.id, 'spec')).some((p) => p.startsWith(draftArt) && fs.existsSync(p)), 'G474: the spec cites a file of the writer\'s artifact dir');
    ok(await call(W.dirs.socket, 'approve', { attachment: await attachAgain(W), check: approve.id }), 'approve');

    // decompose → check-cards → the spawn
    const kids = await pollUntil(W.proc, 'the card pipelines', () => {
      noEscalation();
      const k = q<{ root: number }>(W, 'SELECT p.root FROM pipelines p JOIN tasks t ON t.id = p.parent_task WHERE t.root = ?', spec);
      return k.length > 0 ? k.map((x) => x.root) : undefined;
    }, 20 * 60_000);
    ok(await call(W.dirs.socket, 'cancel', { attachment: await attachAgain(W), task: spec }), 'cancel');

    const decompose = node('decompose').at(-1)!;
    assert.equal(decompose.state, 'done');
    onOpus(W, spec, 'decompose');
    const cards = artifact(W, decompose.id, 'cards') as unknown[];
    assert.ok(Array.isArray(cards) && cards.length >= 2, `two cards or more (G495): ${cards.length}`);
    onOpus(W, spec, 'check-cards');
    const checks = node('check-cards');
    const decisions: string[] = [];
    for (const c of checks) {
      const rows = attemptsOfNode(W, spec, 'check-cards').filter((a) => a.task === c.id).flatMap((a) => callsOf(W, a.id));
      for (const x of rows) if (x.verdict !== 'allow') assert.ok(x.rule, `a ${x.verdict} row has no rule: ${JSON.stringify(x)}`);
      const v = rows.filter((x) => isTool(x.tool, 'fleet_verdict') && x.verdict === 'allow');
      assert.equal(v.length, 1, `check-cards ${c.id}: one allowed fleet_verdict`);
      decisions.push((JSON.parse(v[0]!.input!) as { decision: string }).decision);
    }
    assert.equal(decisions.at(-1), 'accept', `check-cards' verdicts: ${JSON.stringify(decisions)}`);
    if (decisions.length > 1) process.stdout.write(`NOTE 3l-L2: check-cards ${JSON.stringify(decisions)}\n`);

    // The spawn makes every card pipeline in one transaction (3d), so the first sight of one is all of them.
    const roots = kids;
    assert.equal(roots.length, cards.length, 'one card pipeline per card');
    const tasksDir = path.join(W.dirs.state, 'tasks') + path.sep;
    for (const root of roots) {
      const own = path.join(W.dirs.state, 'tasks', String(root), 'artifacts') + path.sep;
      const ps = paths(artifact(W, root, 'card')).filter((p) => p.startsWith(tasksDir));
      assert.ok(ps.length >= 1, `card ${root} cites its card files (G475)`);
      for (const p of ps) assert.ok(p.startsWith(own) && fs.existsSync(p), `card ${root}'s file ${p} is in its own artifact dir (G529)`);
    }

    // the cancel ends everything; nothing of a card ran on the API
    await pollUntil(W.proc, 'every pipeline cancelled', () => {
      const s = q<{ state: string }>(W, `SELECT state FROM pipelines WHERE root IN (${[spec, ...roots].join(',')})`);
      return s.length === roots.length + 1 && s.every((x) => x.state === 'cancelled') ? true : undefined;
    }, 60_000);
    const cardApi = roots.flatMap((root) => q<{ id: number }>(W, 'SELECT a.id FROM attempts a JOIN tasks t ON t.id = a.task WHERE t.root = ?', root))
      .filter((a) => ranOnEngine(W, a.id));
    assert.deepEqual(cardApi, [], 'G495: no card node ran on the real engine');

    await printUsage(W, '3l-L2');
    assertNoToken(W, W.token!);
    await stopWorld(W);
    assertNoToken(W, W.token!);
  }));
});
