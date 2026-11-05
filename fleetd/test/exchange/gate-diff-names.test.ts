// 3g implementation review (try 1): the rulings beside gate-inputs.test.ts. The real diffNames binding (gitDiffNames,
// wire.ts) on a temp repo (G572: untracked files count against the work tree; G573: deletions and both rename sides);
// no uncited group at a gate without a fact-sheet input; a failing diff is a fleetd line, not a failed launch; a card
// list that fails the card check at delivery is said so in a fleetd line.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gateInputs, gitDiffNames } from '../../src/exchange/gate-inputs.ts';
import { buildFirstTurn } from '../../src/exchange/first-turn.ts';
import { ensureExchangeDir } from '../../src/exchange/dirs.ts';
import { paths } from '../../src/daemon/paths.ts';
import { artifactDir, DiskArtifacts } from '../../src/ports/artifacts.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { NodeDef } from '../../src/config/types.ts';
import { FakeClock } from '../helpers/clock.ts';
import { memoryStore, seedPipeline, seedTask, T0 } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';

describe('3g gitDiffNames: the production binding on a real repo', () => {
  it('with <to>: added, modified, deleted, both rename sides, a newline in a name; without: also untracked, not ignored', async () => {
    const dir = fs.realpathSync(tmpDir('fleetd-gate-diff-'));
    const env = { PATH: process.env.PATH!, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
    const sh = (...a: string[]): string => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', ...a], { cwd: dir, env }).toString();
    const put = (f: string, s: string): void => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
    sh('init', '-q', '-b', 'main');
    for (const f of ['mod.txt', 'del.txt', 'ren.txt', 'nl\nname.txt']) put(f, `content of ${f}\n`.repeat(5));
    put('.gitignore', 'ignored.txt\n');
    sh('add', '-A'); sh('commit', '-qm', 'base');
    const base = sh('rev-parse', 'HEAD').trim();
    put('added.txt', 'new\n'); put('mod.txt', 'changed\n'); put('nl\nname.txt', 'changed\n');
    fs.rmSync(path.join(dir, 'del.txt'));
    fs.renameSync(path.join(dir, 'ren.txt'), path.join(dir, 'ren2.txt'));
    sh('add', '-A'); sh('commit', '-qm', 'head');
    const head = sh('rev-parse', 'HEAD').trim();
    put('untracked.txt', 'u\n'); put('untracked\nnl.txt', 'u\n'); put('newdir/x.txt', 'u\n'); put('ignored.txt', 'i\n');
    const e = { gitDir: path.join(dir, '.git'), workTree: dir, env };

    const committed = ['added.txt', 'del.txt', 'mod.txt', 'nl\nname.txt', 'ren.txt', 'ren2.txt'];
    assert.deepEqual((await gitDiffNames(e, base, head)).sort(), committed.sort());
    assert.deepEqual(new Set(await gitDiffNames(e, base, null)),
      new Set([...committed, 'untracked.txt', 'untracked\nnl.txt', 'newdir/x.txt']), 'the work tree adds untracked files, not ignored ones');
  });
});

function gateFx() {
  const root = fs.realpathSync(tmpDir('fleetd-gate-rule-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 's.sock') });
  const cfg = loadHarnessConfig(root);
  const store = memoryStore(new FakeClock(T0));
  const card = seedPipeline(store, { template: 'software' });
  return { root, p, cfg, store, card };
}

describe('3g gate rulings', () => {
  const gate = (inputs: string[]): NodeDef => ({ id: 'g', function: 'check', by: 'judge', in: inputs, commit: true }) as NodeDef;

  it('a gate with no fact-sheet input gets no uncited group, only executable config', async () => {
    const f = gateFx();
    f.store.pipelines.setLastGate(f.card, 'a'.repeat(40));
    const t = seedTask(f.store, f.card, { node: 'g', fn: 'check', state: 'running' });
    const r = await gateInputs({ store: f.store, config: () => f.cfg, diffNames: async () => ['src/a.ts', 'CLAUDE.md'] },
      f.store.tasks.get(t)!, { node: gate(['card']), factSheet: undefined });
    assert.deepEqual(r?.groups.map((g) => g.citations.map((c) => c.path)), [['CLAUDE.md']]);
  });

  it('a diff that fails is a fleetd line saying so, with no flags', async () => {
    const f = gateFx();
    const t = seedTask(f.store, f.card, { node: 'g', fn: 'check', state: 'running' });
    const r = await gateInputs({ store: f.store, config: () => f.cfg, diffNames: async () => { throw new Error('bad revision\u001b'); } },
      f.store.tasks.get(t)!, { node: gate(['card', 'fact-sheet']), factSheet: [] });
    assert.equal(r?.groups.length, 0);
    assert.match(r!.lines.join('\n'), /unavailable \(fleetd logged why\)/);
    assert.doesNotMatch(r!.lines.join('\n'), /bad revision/, 'git\'s error text stays out of the turn');
    assert.ok(!/[\u0000-\u001f]/.test(r!.lines.join('')), 'escaped');
  });

  it('a card list that fails the card check at delivery (max_cards lowered) is named in a fleetd line', async () => {
    const f = gateFx();
    const spec = seedPipeline(f.store, { template: 'spec' });
    const dec = seedTask(f.store, spec, { node: 'decompose', fn: 'produce', state: 'done' });
    f.store.tasks.update(dec, { performer: { kind: 'agent', type: 'card-writer' }, out_artifacts: ['cards[]'] });
    const dir = artifactDir(f.p, dec);
    fs.mkdirSync(dir, { recursive: true });
    for (const n of [1, 2]) fs.writeFileSync(path.join(dir, `card-${n}.md`), `card ${n}\n`);
    const arts = new DiskArtifacts({ store: f.store, paths: f.p });
    arts.writeArtifact(f.store.tasks.get(dec)!, 'cards[]', [1, 2].map((n) => ({ input: [{ header: `Card ${n}`, citations: [{ path: path.join(dir, `card-${n}.md`) }] }] })));
    const check = seedTask(f.store, spec, { node: 'check-cards', fn: 'check', state: 'running' });
    f.store.tasks.update(check, { performer: { kind: 'judge' }, in_artifacts: ['cards[]'] });
    const cfg = { ...f.cfg, policy: { ...f.cfg.policy, max_cards: 1 } };
    const attempt = f.store.attempts.start({ task: check, endpoint: 'anthropic', model: 'opus', account: 'owner', agent_type_def: {}, template_def: {} });
    const exch = ensureExchangeDir(f.p, check, attempt, 1);
    const t = await buildFirstTurn({ paths: f.p, store: f.store, engine: { inputs: () => ({ 'cards[]': dec }) }, artifacts: arts,
      citations: createCitationValidator(), current: () => fsTreeView(f.root, 'rev-1'), gate: { config: () => cfg, diffNames: async () => [] } },
    { task: check, attempt, worktree: f.root, exchangeDir: exch });
    assert.match(t.text, /card files are not delivered: the list fails the card check/);
    assert.deepEqual(fs.readdirSync(path.join(exch, String(dec))), ['cards.json']);
  });
});
