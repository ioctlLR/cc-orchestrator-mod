// project-remove (src/git/project-remove.ts; owner, 2026-11-06 00:46 and 2026-11-08): the inverse of projectCreate.
// Refused while an open pipeline belongs to the project; archives by default, deletes with purge; package caches
// (including a read-only Gradle `ro/`) and leftover worktree dirs go either way.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { projectCreate } from '../../src/git/project-create.ts';
import { projectRemove } from '../../src/git/project-remove.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths } from '../../src/daemon/paths.ts';
import type { ProjectKey } from '../../src/domain.ts';
import { CallError } from '../../src/socket/protocol.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore, seedPipeline } from '../helpers/store.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';

const KEY = 'local/o/widget' as ProjectKey;
const NOW = Date.UTC(2026, 10, 8, 12, 0, 0);

async function world() {
  const root = tmpDir();
  const configDir = path.join(root, 'config');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const p = paths({ stateDir: state, configDir, socket: path.join(root, 'run', 'fleetd.sock'), projects: path.join(state, 'projects') });
  await ensureGitconfig(p);
  const checkout = path.join(root, 'work', 'widget');
  await projectCreate({ source: 'local', org: 'o', repo: 'widget', account: 'owner', checkout, object_format: 'sha1', branch: 'main',
    merge: { target: 'main', unit_test: 't', ecosystems: [], inputs: [], build_scripts: [], network_exceptions: [], land: 'build', build: 'b', approval: 'report' } },
  { paths: p, configDir, config: () => loadHarnessConfig(root) });
  // A Gradle cache with its read-only ro/, and a leftover worktree dir.
  const ro = path.join(p.pkg, KEY, 'gradle', 'ro', 'modules-2');
  fs.mkdirSync(ro, { recursive: true });
  fs.writeFileSync(path.join(ro, 'x.jar'), 'x');
  fs.chmodSync(ro, 0o500);
  fs.chmodSync(path.dirname(ro), 0o500);
  fs.mkdirSync(path.join(p.worktrees, KEY, '7'), { recursive: true });
  const store = memoryStore();
  const remove = (purge?: boolean) => projectRemove({ key: KEY, ...(purge === undefined ? {} : { purge }) },
    { paths: p, configDir, config: () => loadHarnessConfig(root), store, now: () => NOW });
  const file = (f: string) => path.join(configDir, 'projects', 'local', 'o', f);
  return { root, p, store, remove, file, checkout };
}

const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { if (e instanceof CallError) return e.code; throw e; }
  return 'ok';
};

describe('projectRemove', { timeout: 60_000 }, () => {
  it('archives the clone and both config files, deletes caches and worktree dirs; the loader no longer lists it', async () => {
    const w = await world();
    const r = w.remove();
    const want = path.join(w.p.stateDir, 'archive', 'local', 'o', 'widget', '2026-11-08T12-00-00-000Z');
    assert.deepEqual(r, { key: KEY, archived: want, checkout: w.checkout });
    assert.deepEqual(fs.readdirSync(want).sort(), ['clone', 'merge.json', 'project.json']);
    assert.ok(fs.existsSync(path.join(want, 'clone', 'HEAD')), 'the bare clone moved whole');
    assert.equal(fs.existsSync(w.file('widget.json')), false);
    assert.equal(fs.existsSync(w.file('widget.merge.json')), false);
    assert.equal(fs.existsSync(path.join(w.p.projects, KEY)), false);
    assert.equal(fs.existsSync(path.join(w.p.pkg, KEY)), false, 'the read-only Gradle cache is gone');
    assert.equal(fs.existsSync(path.join(w.p.worktrees, KEY)), false);
    assert.equal(loadHarnessConfig(w.root).projects.has(KEY), false);
  });

  it('purge deletes instead of archiving', async () => {
    const w = await world();
    assert.equal(w.remove(true).archived, null);
    assert.equal(fs.existsSync(path.join(w.p.stateDir, 'archive')), false);
    assert.equal(fs.existsSync(path.join(w.p.projects, KEY)), false);
    assert.equal(fs.existsSync(w.file('widget.json')), false);
  });

  it('an open pipeline of the project: 409, nothing moved; another project\'s or a closed one does not count', async () => {
    const w = await world();
    seedPipeline(w.store, { project: 'local/o/other' as ProjectKey });
    const mine = seedPipeline(w.store, { project: KEY });
    assert.equal(code(() => w.remove()), 'conflict');
    assert.ok(fs.existsSync(w.file('widget.json')));
    assert.ok(fs.existsSync(path.join(w.p.pkg, KEY)));
    w.store.pipelines.close(mine, 'closed');
    assert.equal(code(() => w.remove()), 'ok');
  });

  it('an unknown project: 404', async () => {
    const w = await world();
    w.remove();
    assert.equal(code(() => w.remove()), 'not_found');
  });
});
