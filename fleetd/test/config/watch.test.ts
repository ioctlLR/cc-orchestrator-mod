// Sub-item 2b: the config watcher (STEP-1-PLAN §2.2 ConfigSource, §3 Item 2 "2b" watch bullet; G3).
//
// Seam this file relies on, src/config/watch.ts:
//   watchConfig(dir, deps: LoadDeps & { clock: Clock; debounceMs?: number }): ConfigSource
//   LoadDeps is loadConfig's (load.test.ts). It loads synchronously before returning (current() is
//   ready at once), then watches with real fs.watch on the config dir and its subdirectories, and
//   reloads after `debounceMs` (default 200) of quiet, timed on deps.clock.
//
// How the tests drive it: a file is changed for real; the test waits (bounded, polling) until the
// watcher has armed its debounce timer on the FakeClock (clock.pending > 0), then advances fake
// time. No fixed sleeps; each wait gives up after 2 s.
//
// Pinned rules (the plan is silent; these are the defaults 2b builds on):
// - The debounce uses one timer on deps.clock, re-armed by every fs event, so it fires
//   `debounceMs` after the last event. The watcher sets no other timer on the clock.
// - A reload re-reads the whole tree. `changedFiles` lists the config files (config-dir-relative,
//   '/'-separated, as ConfigError.file; order unspecified) whose contents differ from the last
//   reload's, or that appeared or disappeared. Only files the loader reads count: router.key,
//   tokens/**, editor backups and the like never appear there. A reload in which no such file
//   changed emits nothing (so a touch, or an event for a secret, is silent).
// - A changed file that is now bad (parse, schema) keeps its last good entity in the new snapshot,
//   and the snapshot's `errors` carry the new error; `change` is emitted (the errors changed). This
//   holds for singleton files too (policy.json keeps its last good values). At startup there is no
//   last good: the entity is absent (load.test.ts).
// - A deleted file's entity is gone, and so is any error it had.
// - Each reload builds a new FleetConfig; the previous one is never mutated, so a reader holding
//   it sees no change, partial or whole. current() returns the snapshot the last change carried.
// - New directories under the config dir (a new projects/<source>/<org>/) are watched too.
// - close() closes every fs watcher and clears the pending timer; no change follows.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { watchConfig } from '../../src/config/watch.ts';
import type { ConfigSource, FleetConfig } from '../../src/config/types.ts';
import { FakeClock } from '../helpers/clock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { basicJson, copyBasic, dumpConfig, loadDeps, stringsIn, type ConfigTreeSpec } from '../helpers/config-tree.ts';

interface Watched {
  dir: string;
  src: ConfigSource;
  clock: FakeClock;
  changes: { cfg: FleetConfig; files: string[] }[];
}

function start(overlay: ConfigTreeSpec = {}, debounceMs?: number): Watched {
  const dir = copyBasic(tmpDir(), overlay);
  const clock = new FakeClock(1_000_000);
  const src = watchConfig(dir, { ...loadDeps(), clock, ...(debounceMs === undefined ? {} : { debounceMs }) });
  after(() => src.close());
  const changes: Watched['changes'] = [];
  src.on('change', (cfg: FleetConfig, files: string[]) => changes.push({ cfg, files: [...files] }));
  return { dir, src, clock, changes };
}

const realTick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const turns = async (n: number): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

async function waitFor(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out after ${ms} ms waiting for ${what}`);
    await realTick();
  }
}

/** Wait for the debounce timer, let any sibling fs events land, then fire it. */
async function fireDebounce(w: Watched, ms = 200): Promise<void> {
  await waitFor(() => w.clock.pending > 0, 'the watcher to arm its debounce timer');
  await turns(3);
  await w.clock.advanceAsync(ms);
}

/** fireDebounce, then wait for the next change event and return it. */
async function nextChange(w: Watched, ms = 200): Promise<Watched['changes'][number]> {
  const n = w.changes.length + 1;
  await fireDebounce(w, ms);
  await waitFor(() => w.changes.length >= n, 'a change event');
  return w.changes[n - 1]!;
}

const json = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';

/** Replace a file by rename from outside the config dir: exactly one fs event. */
function replaceAtomically(path: string, body: string): void {
  const staged = join(tmpDir(), 'staged');
  writeFileSync(staged, body);
  renameSync(staged, path);
}

const haiku = (): any => basicJson('agents/haiku.json');

describe('watchConfig: startup', () => {
  it('current() holds the initial load before any event', () => {
    const w = start();
    const cfg = w.src.current();
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.agents.size, 8);
    assert.equal(w.clock.pending, 0, 'no timer armed without an fs event');
  });

  it('a bad file at startup is absent (no last good yet), and appears once fixed', async () => {
    const w = start({ agents: { haiku: '{ broken' } });
    assert.equal(w.src.current().agents.has('haiku'), false);
    assert.deepEqual(w.src.current().errors.map((e) => [e.file, e.kind]), [['agents/haiku.json', 'parse']]);
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json(haiku()));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['agents/haiku.json']);
    assert.ok(c.cfg.agents.has('haiku'));
    assert.deepEqual(c.cfg.errors, []);
  });
});

describe('watchConfig: debounce on the FakeClock', () => {
  it('fires 200 ms after the event by default, not before', async () => {
    const w = start();
    replaceAtomically(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    await waitFor(() => w.clock.pending > 0, 'the debounce timer');
    await turns(3);
    await w.clock.advanceAsync(199);
    assert.equal(w.clock.pending, 1, 'still waiting at 199 ms');
    assert.equal(w.changes.length, 0);
    await w.clock.advanceAsync(1);
    await waitFor(() => w.changes.length >= 1, 'a change event');
    assert.equal(w.changes.length, 1);
    assert.equal(w.changes[0]!.cfg.agents.get('haiku')!.effort, 'low');
  });

  it('every event re-arms the timer: events at t=0 and t=150 fire once, at t=350', async () => {
    const w = start();
    const t0 = w.clock.now();
    replaceAtomically(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    await waitFor(() => w.clock.pending > 0, 'the debounce timer');
    await turns(3);
    await w.clock.advanceAsync(150);
    assert.equal(w.changes.length, 0);
    let firedAt = -1;
    w.src.on('change', () => { if (firedAt < 0) firedAt = w.clock.now() - t0; });
    // Second event at t=150. Wait until it has re-armed: the old deadline (t=200) must no longer fire.
    replaceAtomically(join(w.dir, 'agents', 'judge.json'), json({ ...basicJson('agents/judge.json'), effort: 'max' }));
    const origSet = w.clock.setTimeout.bind(w.clock);
    let rearmed = false;
    w.clock.setTimeout = (fn, ms) => { rearmed = true; return origSet(fn, ms); };
    await waitFor(() => rearmed, 'the second event to re-arm the debounce timer');
    await turns(3);
    await w.clock.advanceAsync(199);           // t=349: past the first deadline, before the second
    assert.equal(w.changes.length, 0, 'no change at the first deadline');
    assert.equal(w.clock.pending, 1);
    await w.clock.advanceAsync(1);             // t=350
    await waitFor(() => w.changes.length >= 1, 'a change event');
    assert.equal(w.changes.length, 1);
    assert.equal(firedAt, 350);
    assert.deepEqual([...w.changes[0]!.files].sort(), ['agents/haiku.json', 'agents/judge.json']);
  });

  it('honours debounceMs', async () => {
    const w = start({}, 50);
    replaceAtomically(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    await waitFor(() => w.clock.pending > 0, 'the debounce timer');
    await turns(3);
    await w.clock.advanceAsync(49);
    assert.equal(w.changes.length, 0);
    assert.equal(w.clock.pending, 1);
    await w.clock.advanceAsync(1);
    await waitFor(() => w.changes.length >= 1, 'a change event');
  });

  it('two files edited inside one window give one change listing both', async () => {
    const w = start();
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    writeFileSync(join(w.dir, 'agents', 'judge.json'), json({ ...basicJson('agents/judge.json'), effort: 'max' }));
    const c = await nextChange(w);
    assert.equal(w.changes.length, 1);
    assert.deepEqual([...c.files].sort(), ['agents/haiku.json', 'agents/judge.json']);
    assert.equal(c.cfg.agents.get('haiku')!.effort, 'low');
    assert.equal(c.cfg.agents.get('judge')!.effort, 'max');
  });

  it('a file rewritten with identical contents is not a change', async () => {
    const w = start();
    writeFileSync(join(w.dir, 'agents', 'judge.json'), readBack(w.dir, 'agents/judge.json'));
    await fireDebounce(w);
    // Then a real change: the first change event seen must be this one alone.
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    const c = await nextChange(w);
    assert.equal(w.changes.length, 1);
    assert.deepEqual(c.files, ['agents/haiku.json']);
  });

  it('an unchanged file in the same window is not listed', async () => {
    const w = start();
    writeFileSync(join(w.dir, 'agents', 'judge.json'), readBack(w.dir, 'agents/judge.json'));
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['agents/haiku.json']);
  });
});

function readBack(dir: string, rel: string): string {
  return readFileSync(join(dir, rel), 'utf8');
}

describe('watchConfig: what a change carries', () => {
  it('editing an agent file emits one change with the new config and the changed path', async () => {
    const w = start();
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    const c = await nextChange(w);
    assert.equal(w.changes.length, 1);
    assert.deepEqual(c.files, ['agents/haiku.json']);
    assert.equal(c.cfg.agents.get('haiku')!.effort, 'low');
    assert.equal(w.src.current(), c.cfg, 'current() is the snapshot the change carried');
    assert.deepEqual(c.cfg.errors, []);
  });

  it('an invalid version keeps the last good entity and adds the error (G3)', async () => {
    const w = start();
    const before = w.src.current().agents.get('haiku');
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), '{ "name": "haiku", ');
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['agents/haiku.json']);
    assert.deepEqual(c.cfg.agents.get('haiku'), before);
    assert.deepEqual(c.cfg.errors.map((e) => [e.file, e.kind]), [['agents/haiku.json', 'parse']]);

    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), colour: 'blue' }));
    const c2 = await nextChange(w);
    assert.deepEqual(c2.cfg.agents.get('haiku'), before, 'still the last good version');
    assert.deepEqual(c2.cfg.errors.map((e) => [e.file, e.kind]), [['agents/haiku.json', 'schema']]);

    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    const c3 = await nextChange(w);
    assert.equal(c3.cfg.agents.get('haiku')!.effort, 'low');
    assert.deepEqual(c3.cfg.errors, []);
  });

  it('a file still in error keeps its last good entity and its error when another file changes', async () => {
    const w = start();
    const before = w.src.current().agents.get('haiku');
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), '{ "name": "haiku", ');
    await nextChange(w);
    writeFileSync(join(w.dir, 'agents', 'judge.json'), json({ ...basicJson('agents/judge.json'), effort: 'max' }));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['agents/judge.json']);
    assert.equal(c.cfg.agents.get('judge')!.effort, 'max');
    assert.deepEqual(c.cfg.agents.get('haiku'), before, 'haiku keeps its last good version');
    assert.deepEqual(c.cfg.errors.map((e) => [e.file, e.kind]), [['agents/haiku.json', 'parse']]);
  });

  it('an invalid policy.json keeps the last good policy', async () => {
    const w = start({ policy: { ...basicJson('policy.json'), poll_interval_ms: 4000 } });
    assert.equal(w.src.current().policy.poll_interval_ms, 4000);
    writeFileSync(join(w.dir, 'policy.json'), json({ ...basicJson('policy.json'), poll_interval_ms: 7000, typo: true }));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['policy.json']);
    assert.equal(c.cfg.policy.poll_interval_ms, 4000);
    assert.deepEqual(c.cfg.errors.map((e) => [e.file, e.kind]), [['policy.json', 'schema']]);
  });

  it('G522: with a local_equivalent declared, deleting prompts/haiku.md reloads with the ref error', async () => {
    const w = start({ agents: { 'fact-gatherer': { ...basicJson('agents/fact-gatherer.json'), local_equivalent: 'test-writer' } } });
    assert.deepEqual(w.src.current().errors, []);
    rmSync(join(w.dir, 'prompts', 'haiku.md'));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['prompts/haiku.md']);
    assert.deepEqual(c.cfg.errors.map((e) => [e.file, e.kind]), [['agents/fact-gatherer.json', 'ref']]);
  });

  it('deleting a file removes the entity', async () => {
    const w = start();
    rmSync(join(w.dir, 'agents', 'haiku.json'));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['agents/haiku.json']);
    assert.equal(c.cfg.agents.has('haiku'), false);
    assert.equal(c.cfg.agents.size, 7);
    assert.deepEqual(c.cfg.errors, []);
  });

  it('deleting a file that is in error removes its last good entity and its error', async () => {
    const w = start();
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), 'nope');
    await nextChange(w);
    rmSync(join(w.dir, 'agents', 'haiku.json'));
    const c = await nextChange(w);
    assert.equal(c.cfg.agents.has('haiku'), false);
    assert.deepEqual(c.cfg.errors, []);
  });

  it('a new template file appears', async () => {
    const w = start();
    const extra = {
      name: 'extra', input: 'brief', workspace: 'git',
      nodes: [{ id: 'a', function: 'produce', by: 'implementer', in: ['brief'], out: ['notes'] }],
    };
    writeFileSync(join(w.dir, 'templates', 'extra.json'), json(extra));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['templates/extra.json']);
    assert.equal(c.cfg.templates.get('extra')!.nodes[0]!.by, 'implementer');
    assert.equal(c.cfg.templates.size, 6);
  });

  it('a project in a new <source>/<org> dir appears, and later edits to it are seen', async () => {
    const w = start();
    mkdirSync(join(w.dir, 'projects', 'GitHub', 'ioctlLR'), { recursive: true });
    const file = join(w.dir, 'projects', 'GitHub', 'ioctlLR', 'composer-meter.json');
    writeFileSync(file, json({ account: 'second' }));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['projects/GitHub/ioctlLR/composer-meter.json']);
    assert.equal(c.cfg.projects.get('GitHub/ioctlLR/composer-meter')!.account, 'second');

    writeFileSync(file, json({ account: 'second', forge_remote: 'git@github.com:ioctlLR/composer-meter.git' }));
    const c2 = await nextChange(w);
    assert.deepEqual(c2.files, ['projects/GitHub/ioctlLR/composer-meter.json']);
    assert.equal(c2.cfg.projects.get('GitHub/ioctlLR/composer-meter')!.forge_remote, 'git@github.com:ioctlLR/composer-meter.git');
  });

  it('the snapshot is replaced as a whole: a reader holding the old one sees no change', async () => {
    const w = start();
    const old = w.src.current();
    const dumped = dumpConfig(old);
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    rmSync(join(w.dir, 'templates', 'linear.json'));
    writeFileSync(join(w.dir, 'agents', 'judge.json'), '{');
    const c = await nextChange(w);
    assert.notEqual(c.cfg, old);
    assert.notEqual(c.cfg.agents, old.agents);
    assert.notEqual(c.cfg.templates, old.templates);
    assert.notEqual(c.cfg.errors, old.errors);
    assert.equal(dumpConfig(old), dumped, 'the old snapshot is untouched');
    assert.equal(old.agents.get('haiku')!.effort, undefined);
    assert.ok(old.templates.has('linear'));
    assert.deepEqual(old.errors, []);
    assert.equal(c.cfg.templates.has('linear'), false);
  });
});

describe('watchConfig: secrets are never read (G28, §2b, §12)', () => {
  it('router.key and token files never enter a FleetConfig or changedFiles', async () => {
    const first = { 'router.key': 'rk-SECRET-first-0001', 'tokens/owner.token': 'sk-ant-oat01-SECRET-first' };
    const w = start({ files: first });
    writeFileSync(join(w.dir, 'router.key'), 'rk-SECRET-second-0002');
    writeFileSync(join(w.dir, 'tokens', 'second.token'), 'sk-ant-oat01-SECRET-second');
    writeFileSync(join(w.dir, 'accounts', 'owner.token'), 'sk-ant-oat01-SECRET-beside');
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    const c = await nextChange(w);
    assert.deepEqual(c.files, ['agents/haiku.json']);
    const all = [...stringsIn(c.cfg), ...stringsIn(w.src.current())];
    for (const secret of ['rk-SECRET-first-0001', 'sk-ant-oat01-SECRET-first', 'rk-SECRET-second-0002', 'sk-ant-oat01-SECRET-second', 'sk-ant-oat01-SECRET-beside'])
      assert.ok(!all.some((s) => s.includes(secret)), `secret ${secret} entered the snapshot`);
  });

  it('a change to router.key alone emits nothing', async () => {
    const w = start({ files: { 'router.key': 'rk-SECRET-a' } });
    replaceAtomically(join(w.dir, 'router.key'), 'rk-SECRET-b');
    // Relies on "every fs event re-arms the debounce": an event for a file the loader ignores still
    // arms the timer; the reload then finds no changed config file and emits nothing.
    await fireDebounce(w);
    // then a real change: the first event seen must be it alone
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    const c = await nextChange(w);
    assert.equal(w.changes.length, 1);
    assert.deepEqual(c.files, ['agents/haiku.json']);
  });
});

describe('watchConfig: close', () => {
  it('clears the pending debounce timer and emits nothing after', async () => {
    const w = start();
    writeFileSync(join(w.dir, 'agents', 'haiku.json'), json({ ...haiku(), effort: 'low' }));
    await waitFor(() => w.clock.pending > 0, 'the debounce timer');
    w.src.close();
    assert.equal(w.clock.pending, 0);
    await w.clock.advanceAsync(10_000);
    await turns(3);
    assert.equal(w.changes.length, 0);
  });

  it('is idempotent', () => {
    const w = start();
    w.src.close();
    w.src.close();
    assert.equal(w.clock.pending, 0);
  });
});
