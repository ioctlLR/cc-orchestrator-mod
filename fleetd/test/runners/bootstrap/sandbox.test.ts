// 6b, G220: the seam G143's cache layout needs in 3b's line and 6a's runner (DESIGN §4 Caches "a tmpfs at the
// cache root with the content dirs ro-bound inside"; G175: LineSpec could not express it). ESA's bwrapArgs
// has no tmpfs option, so fleetd's line adds it after cutting ESA's mounts.
//
// Seam (additive):
//   src/sandbox/bwrap.ts   LineSpec gains `tmpfs?: string[]` (NetSpec inherits it)
//   src/runners/run.ts     RunSpec gains `tmpfs?: string[]`, passed to the LineSpec unchanged
//
// Rules pinned here:
//   - scriptLine and netLine emit `--tmpfs <real path>` among the mounts (before `--chdir`), before every
//     bind whose destination is inside it, so the read-only content dirs land on top of it.
//   - A tmpfs that is, or covers, the cwd, an rw bind or the home is refused (it would hide them).
//   - ScriptRunner.run passes RunSpec.tmpfs to the line it builds (through RunDeps.lines).
//
// Until src/runners/bootstrap/index.ts exists this file fails to import (through rig.ts, whose SYSTEM_PATH it
// uses), like the rest of 6b's.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { netLine, scriptLine, type LineSpec, type NetSpec } from '../../../src/sandbox/bwrap.ts';
import { ScriptRunner, type RunSpec } from '../../../src/runners/run.ts';
import { GitWorktrees } from '../../../src/git/worktrees.ts';
import { ensureGitconfig } from '../../../src/git/env.ts';
import { paths } from '../../../src/daemon/paths.ts';
import { memoryStore, seedPipeline, seedTask } from '../../helpers/store.ts';
import { loadHarnessConfig } from '../../helpers/socket-client.ts';
import { fleetClone } from '../../helpers/git-repo.ts';
import { tmpDir } from '../../helpers/tmp.ts';
import { SYSTEM_PATH, type RunSpecX } from './rig.ts';

type Spec = LineSpec & { tmpfs: string[] };

function spec(): Spec & { other: string } {
  const root = fs.realpathSync(tmpDir('fleetd-tmpfs-'));
  const cache = path.join(root, 'pkg', 'uv');
  const wt = path.join(root, 'wt');
  const home = path.join(root, 'home');
  const other = path.join(root, 'out');
  for (const d of [path.join(cache, 'archive-v0'), path.join(cache, 'sdists-v9'), wt, home, other]) fs.mkdirSync(d, { recursive: true });
  return {
    cwd: wt, ro: [path.join(cache, 'archive-v0'), path.join(cache, 'sdists-v9')], rw: [wt, other], homeBinds: [], masked: [],
    env: { PATH: SYSTEM_PATH }, command: ['/bin/true'], home, tmpfs: [cache], other,
  };
}
const at = (argv: string[], flag: string, dest: string) => argv.findIndex((a, i) => a === flag && argv[i + (flag === '--tmpfs' ? 1 : 2)] === dest);

function laidOut(argv: string[], s: Spec): void {
  const t = at(argv, '--tmpfs', s.tmpfs[0]!);
  assert.ok(t >= 0, 'the tmpfs is there');
  for (const d of s.ro) assert.ok(at(argv, '--ro-bind', d) > t, `${d} is bound on top of the tmpfs`);
  assert.ok(argv.indexOf('--chdir') > t, 'among the mounts, before the tail');
}

describe('G220: the line takes a tmpfs', () => {
  it('scriptLine: the tmpfs at the cache root, the content dirs read-only inside it', () => {
    const s = spec();
    laidOut(scriptLine(s), s);
  });

  it('netLine: the same', () => {
    const s = spec();
    const sock = path.join(path.dirname(s.cwd), 'egress.sock');
    fs.writeFileSync(sock, '');
    const n: NetSpec & { tmpfs: string[] } = { ...s, proxySocket: sock, port: 47613 };
    laidOut(netLine(n), s);
  });

  it('refuses a tmpfs that is or covers the cwd, an rw bind or the home', () => {
    const s = spec();
    for (const t of [s.cwd, path.dirname(s.cwd), s.other, s.home]) {
      assert.throws(() => scriptLine({ ...s, tmpfs: [t] } as LineSpec), /tmpfs/, t);
    }
  });
});

describe('G220: ScriptRunner passes RunSpec.tmpfs to the line', () => {
  it('through RunDeps.lines', async () => {
    const root = fs.realpathSync(tmpDir('fleetd-tmpfs-run-'));
    const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
    ensureGitconfig(p);
    const cfg = loadHarnessConfig(root);
    const key = 'local/afward/scratch';
    fleetClone(path.join(p.projects, ...key.split('/')), path.join(root, 'src'), { files: { 'README.md': 'x\n' } });
    const store = memoryStore();
    const wt = new GitWorktrees({ paths: p, store, config: () => cfg });
    const specRoot = seedPipeline(store, { template: 'spec', project: key });
    const task = store.tasks.get(seedTask(store, specRoot, { node: 'land', fn: 'act', state: 'running' }))!;
    const rec = await wt.ensureSpec(specRoot);
    const home = path.join(root, 'home');
    const cache = path.join(root, 'pkg', 'uv');
    for (const d of [home, p.socketDir, path.join(cache, 'archive-v0')]) fs.mkdirSync(d, { recursive: true });
    const bwrap = path.join(root, 'bwrap');
    fs.writeFileSync(bwrap, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const seen: (LineSpec & { tmpfs?: string[] })[] = [];
    const runner = new ScriptRunner({
      paths: p, home, bwrap, worktrees: wt,
      lines: { script: (l: LineSpec) => { seen.push(l); return scriptLine(l); } },
    });
    const run: RunSpecX = { task, root: specRoot, name: 'bootstrap-uv-build', line: 'script', cwd: rec.worktree, command: ['/bin/true'], ro: [path.join(cache, 'archive-v0')], tmpfs: [cache] };
    const r = await runner.run(run as RunSpec);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(seen[0]?.tmpfs, [cache]);
  });
});
