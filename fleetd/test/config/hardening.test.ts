// Sub-item 2b, review round 2: no link followed and no file content in an error message; the template
// validator keeps last-good on a reload; the watcher's max wait and a config dir that does not exist yet.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, loadSnapshot } from '../../src/config/load.ts';
import { watchConfig } from '../../src/config/watch.ts';
import type { ConfigError, FleetConfig } from '../../src/config/types.ts';
import { FakeClock } from '../helpers/clock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { BASIC_CONFIG, acceptAllTemplates, basicJson, copyBasic, loadDeps, stringsIn, type ValidateTemplates } from '../helpers/config-tree.ts';

const SECRET = 'rk-SECRET-router-0123456789';

function errorsFor(cfg: FleetConfig, file: string): ConfigError[] {
  return cfg.errors.filter((e) => e.file === file);
}

function assertNoSecret(cfg: FleetConfig): void {
  assert.ok(!stringsIn(cfg).some((s) => s.includes('rk-SECRET')), 'a secret entered the snapshot');
}

describe('a symbolic link is never followed', () => {
  it('accounts/x.json -> router.key: one io error naming the file, the secret nowhere in the snapshot', () => {
    const dir = copyBasic(tmpDir(), { files: { 'router.key': SECRET } });
    symlinkSync(join(dir, 'router.key'), join(dir, 'accounts', 'leak.json'));
    const cfg = loadConfig(dir, loadDeps());
    const errs = errorsFor(cfg, 'accounts/leak.json');
    assert.equal(errs.length, 1, JSON.stringify(cfg.errors));
    assert.equal(errs[0]!.kind, 'io');
    assert.equal(cfg.accounts.has('leak'), false);
    assert.equal(cfg.accounts.size, 2);
    assert.equal(cfg.errors.length, 1);
    assertNoSecret(cfg);
  });

  it('a link to a valid config file is refused too', () => {
    const dir = copyBasic(tmpDir());
    symlinkSync(join(dir, 'agents', 'haiku.json'), join(dir, 'agents', 'twin.json'));
    const cfg = loadConfig(dir, loadDeps());
    assert.equal(errorsFor(cfg, 'agents/twin.json').length, 1);
    assert.equal(cfg.agents.has('twin'), false);
    assert.equal(cfg.agents.size, 8);
  });

  it('a singleton file that is a link: io error, the defaults, no secret', () => {
    const dir = copyBasic(tmpDir(), { files: { 'router.key': SECRET } });
    rmSync(join(dir, 'policy.json'));
    symlinkSync(join(dir, 'router.key'), join(dir, 'policy.json'));
    const cfg = loadConfig(dir, loadDeps());
    assert.equal(errorsFor(cfg, 'policy.json').length, 1);
    assert.equal(errorsFor(cfg, 'policy.json')[0]!.kind, 'io');
    assert.equal(cfg.policy.poll_interval_ms, 5000);
    assertNoSecret(cfg);
  });

  it('a directory link under projects/ is an io error and is not followed', () => {
    const dir = copyBasic(tmpDir());
    const elsewhere = tmpDir();
    mkdirSync(join(elsewhere, 'org'), { recursive: true });
    writeFileSync(join(elsewhere, 'org', 'repo.json'), JSON.stringify({ account: 'owner' }));
    symlinkSync(elsewhere, join(dir, 'projects', 'linked-source'));
    symlinkSync(join(elsewhere, 'org'), join(dir, 'projects', 'local', 'linked-org'));
    const cfg = loadConfig(dir, loadDeps());
    assert.deepEqual(cfg.errors.map((e) => [e.file, e.kind]).sort(),
      [['projects/linked-source', 'io'], ['projects/local/linked-org', 'io']]);
    assert.deepEqual([...cfg.projects.keys()], ['local/afward/scratch']);
  });

  it('projects/ itself being a link is one io error and nothing under it loads', () => {
    const dir = copyBasic(tmpDir());
    const elsewhere = tmpDir();
    cpSync(join(dir, 'projects'), elsewhere, { recursive: true });
    rmSync(join(dir, 'projects'), { recursive: true });
    symlinkSync(elsewhere, join(dir, 'projects'));
    const cfg = loadConfig(dir, loadDeps());
    assert.deepEqual(cfg.errors.map((e) => [e.file, e.kind]), [['projects', 'io']]);
    assert.equal(cfg.projects.size, 0);
  });

  it('a directory that is a link is not listed', () => {
    const dir = copyBasic(tmpDir());
    const elsewhere = tmpDir();
    cpSync(join(dir, 'agents'), elsewhere, { recursive: true });
    rmSync(join(dir, 'agents'), { recursive: true });
    symlinkSync(elsewhere, join(dir, 'agents'));
    const cfg = loadConfig(dir, loadDeps());
    assert.equal(cfg.agents.size, 0);
    assert.equal(errorsFor(cfg, 'agents').length, 1);
  });
});

describe('no file content in an error message', () => {
  it('a secret in a .json file is a parse error that carries a position only', () => {
    const dir = copyBasic(tmpDir(), { agents: { haiku: SECRET }, accounts: { second: `{"names": ["x"], ${SECRET}` } });
    const cfg = loadConfig(dir, loadDeps());
    const kinds = cfg.errors.map((e) => [e.file, e.kind]);
    assert.deepEqual(kinds.sort(), [['accounts/second.json', 'parse'], ['agents/haiku.json', 'parse']]);
    assertNoSecret(cfg);
  });

  it('an unrecognized key that is not identifier-like is withheld; a plain typo is still named', () => {
    const dir = copyBasic(tmpDir(), {
      agents: {
        haiku: { ...basicJson('agents/haiku.json'), 'sk-ant:oat01:SECRET': 1 },
        judge: { ...basicJson('agents/judge.json'), colour: 'blue' },
      },
    });
    const cfg = loadConfig(dir, loadDeps());
    assert.ok(errorsFor(cfg, 'agents/haiku.json')[0]!.message.length > 0);
    assert.ok(!errorsFor(cfg, 'agents/haiku.json')[0]!.message.includes('SECRET'));
    assert.ok(errorsFor(cfg, 'agents/judge.json')[0]!.message.includes('colour'));
  });

  it("a name that differs from the stem is reported without echoing the name", () => {
    const dir = copyBasic(tmpDir(), { agents: { helper: { ...basicJson('agents/haiku.json'), name: 'sk-SECRET-name' } } });
    const cfg = loadConfig(dir, loadDeps());
    assert.equal(errorsFor(cfg, 'agents/helper.json').length, 1);
    assert.ok(!errorsFor(cfg, 'agents/helper.json')[0]!.message.includes('SECRET'));
  });
});

describe('validateTemplates on a reload keeps the last good templates (G3)', () => {
  it('a validator that throws and then accepts keeps the previous templates and records one error', () => {
    const first = loadSnapshot(BASIC_CONFIG, loadDeps({ validateTemplates: acceptAllTemplates }));
    assert.equal(first.cfg.templates.size, 5);
    let calls = 0;
    const flaky: ValidateTemplates = (all, types) => { if (++calls === 1) throw new Error('boom'); return acceptAllTemplates(all, types); };
    const next = loadSnapshot(BASIC_CONFIG, loadDeps({ validateTemplates: flaky }), first.cfg);
    assert.deepEqual([...next.cfg.templates.keys()].sort(), [...first.cfg.templates.keys()].sort());
    assert.equal(next.cfg.templates.get('linear'), first.cfg.templates.get('linear'));
    assert.equal(next.cfg.errors.length, 1);
    assert.match(next.cfg.errors[0]!.message, /boom/);
  });

  it('at startup a validator that throws leaves no templates', () => {
    const cfg = loadConfig(BASIC_CONFIG, loadDeps({ validateTemplates: () => { throw new Error('boom'); } }));
    assert.equal(cfg.templates.size, 0);
    assert.equal(cfg.errors.length, 1);
  });

  it('a template it now rejects keeps its last good version, with the error', () => {
    const first = loadSnapshot(BASIC_CONFIG, loadDeps());
    const reason = 'now invalid';
    const next = loadSnapshot(BASIC_CONFIG, loadDeps({
      validateTemplates: (all) => {   // rejects the freshly read 'checked', accepts the restored last-good object
        const accepted = new Map(all);
        if (all.get('checked') === first.cfg.templates.get('checked')) return { accepted, errors: [] };
        accepted.delete('checked');
        return { accepted, errors: [{ name: 'checked', reason }] };
      },
    }), first.cfg);
    assert.equal(next.cfg.templates.get('checked'), first.cfg.templates.get('checked'));
    assert.equal(next.cfg.templates.size, 5);
    assert.equal(next.cfg.errors.length, 1);
    assert.equal(next.cfg.errors[0]!.file, 'templates/checked.json');
    assert.ok(next.cfg.errors[0]!.message.includes(reason));
  });

  // 4a's checks as far as these tests need: `by` is an agent type or a performer, a spawn target is itself accepted.
  const realistic: ValidateTemplates = (all, agentTypes) => {
    const performer = (by: string): boolean => by === 'judge' || by === 'user' || by.startsWith('script:') || by.startsWith('external:');
    const errors: { name: string; reason: string }[] = [];
    const accepted = new Map(all);
    for (const [name, t] of all) {
      const bad = t.nodes.map((n) => n.by).find((by) => by !== undefined && !performer(by) && !agentTypes.has(by));
      if (bad !== undefined) { accepted.delete(name); errors.push({ name, reason: `by "${bad}" is not an agent type` }); }
    }
    for (let again = true; again;) {
      again = false;
      for (const [name, t] of [...accepted]) {
        const gone = t.nodes.map((n) => n.spawn?.template).find((s) => s !== undefined && !accepted.has(s));
        if (gone === undefined) continue;
        accepted.delete(name);
        errors.push({ name, reason: `spawns "${gone}", which is not accepted` });
        again = true;
      }
    }
    return { accepted, errors };
  };

  function dirWithoutImplementer(): string {
    const dir = copyBasic(tmpDir());
    rmSync(join(dir, 'agents', 'implementer.json'));
    return dir;
  }

  it('last-good versions are validated again: a removed agent type takes its templates and their spawners with it', () => {
    const first = loadSnapshot(BASIC_CONFIG, loadDeps({ validateTemplates: realistic }));
    assert.equal(first.cfg.templates.size, 5);
    assert.deepEqual(first.cfg.errors, []);
    const next = loadSnapshot(dirWithoutImplementer(), loadDeps({ validateTemplates: realistic }), first.cfg);
    assert.deepEqual([...next.cfg.templates.keys()], ['qa-like']);
    assert.deepEqual(next.cfg.errors.map((e) => e.file).sort(),
      ['templates/checked.json', 'templates/linear.json', 'templates/software-like.json', 'templates/spec-like.json']);
    assert.ok(next.cfg.errors.every((e) => e.kind === 'schema'));
    assert.ok(!next.cfg.errors.some((e) => e.message.includes('keeping')));
  });

  it('a validator that throws once keeps only the last-good templates that validate again', () => {
    const first = loadSnapshot(BASIC_CONFIG, loadDeps({ validateTemplates: realistic }));
    let calls = 0;
    const flaky: ValidateTemplates = (all, types) => { if (++calls === 1) throw new Error('boom'); return realistic(all, types); };
    const next = loadSnapshot(dirWithoutImplementer(), loadDeps({ validateTemplates: flaky }), first.cfg);
    assert.equal(calls, 2);
    assert.deepEqual([...next.cfg.templates.keys()], ['qa-like']);
    assert.ok(next.cfg.errors.some((e) => e.file === 'templates' && e.message.includes('boom')));
  });

  it('a validator that always throws keeps no template', () => {
    const first = loadSnapshot(BASIC_CONFIG, loadDeps());
    const next = loadSnapshot(BASIC_CONFIG, loadDeps({ validateTemplates: () => { throw new Error('boom'); } }), first.cfg);
    assert.equal(next.cfg.templates.size, 0);
  });

  it('at startup a rejected template is absent (no last good)', () => {
    const cfg = loadConfig(BASIC_CONFIG, loadDeps({
      validateTemplates: (all) => {
        const accepted = new Map(all);
        accepted.delete('checked');
        return { accepted, errors: [{ name: 'checked', reason: 'bad' }] };
      },
    }));
    assert.equal(cfg.templates.has('checked'), false);
  });
});

// ---- the watcher ----

const realTick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const turns = async (n: number): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

async function waitFor(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out after ${ms} ms waiting for ${what}`);
    await realTick();
  }
}

/** Count every setTimeout the watcher makes on the clock. */
function countTimeouts(clock: FakeClock): { n: number } {
  const counter = { n: 0 };
  const orig = clock.setTimeout.bind(clock);
  clock.setTimeout = (fn, ms) => { counter.n++; return orig(fn, ms); };
  return counter;
}

describe('watchConfig: max wait', () => {
  it('steady writes cannot defer the reload past 5 x debounceMs', async () => {
    const dir = copyBasic(tmpDir());
    const clock = new FakeClock(1_000_000);
    const src = watchConfig(dir, { ...loadDeps(), clock });
    after(() => src.close());
    const t0 = clock.now();
    let firedAt = -1;
    src.on('change', () => { if (firedAt < 0) firedAt = clock.now() - t0; });
    const timeouts = countTimeouts(clock);
    for (let i = 1; i <= 9 && firedAt < 0; i++) {
      const before = timeouts.n;
      writeFileSync(join(dir, 'agents', 'haiku.json'), JSON.stringify({ ...basicJson('agents/haiku.json'), effort: `e${i}` }) + '\n');
      await waitFor(() => timeouts.n > before, 'the write to re-arm the timer');
      await turns(3);
      await clock.advanceAsync(150);   // each write 150 ms after the last: the debounce alone would never fire
      await turns(3);
    }
    await waitFor(() => firedAt >= 0, 'a change event');
    assert.ok(firedAt <= 1000, `fired at ${firedAt} ms`);
    assert.ok(firedAt > 0);
  });

  it('honours maxWaitMs', async () => {
    const dir = copyBasic(tmpDir());
    const clock = new FakeClock(0);
    const src = watchConfig(dir, { ...loadDeps(), clock, debounceMs: 100, maxWaitMs: 250 });
    after(() => src.close());
    let firedAt = -1;
    src.on('change', () => { if (firedAt < 0) firedAt = clock.now(); });
    const timeouts = countTimeouts(clock);
    for (let i = 1; i <= 6 && firedAt < 0; i++) {
      const before = timeouts.n;
      writeFileSync(join(dir, 'agents', 'haiku.json'), JSON.stringify({ ...basicJson('agents/haiku.json'), effort: `e${i}` }) + '\n');
      await waitFor(() => timeouts.n > before, 'the write to re-arm the timer');
      await turns(3);
      await clock.advanceAsync(80);
      await turns(3);
    }
    await waitFor(() => firedAt >= 0, 'a change event');
    assert.ok(firedAt <= 250, `fired at ${firedAt} ms`);
  });
});

describe('watchConfig: a config dir that does not exist yet', () => {
  it('starts empty, and picks the tree up when the dir appears, then watches it', async () => {
    const parent = tmpDir();
    const dir = join(parent, 'fleet-config');
    const clock = new FakeClock(0);
    const src = watchConfig(dir, { ...loadDeps(), clock });
    after(() => src.close());
    const changes: { cfg: FleetConfig; files: string[] }[] = [];
    src.on('change', (cfg, files) => changes.push({ cfg, files: [...files] }));
    assert.equal(src.current().agents.size, 0);
    assert.ok(src.current().errors.some((e) => e.file === 'endpoints.json'));

    copyBasic(dir);
    await waitFor(() => clock.pending > 0, 'the debounce timer');
    await turns(3);
    await clock.advanceAsync(200);
    await waitFor(() => changes.length >= 1, 'a change event');
    assert.equal(changes[0]!.cfg.agents.size, 8);
    assert.ok(changes[0]!.files.includes('agents/haiku.json'));
    assert.deepEqual(changes[0]!.cfg.errors, []);

    writeFileSync(join(dir, 'agents', 'haiku.json'), JSON.stringify({ ...basicJson('agents/haiku.json'), effort: 'low' }) + '\n');
    await waitFor(() => clock.pending > 0, 'the debounce timer');
    await turns(3);
    await clock.advanceAsync(200);
    await waitFor(() => changes.length >= 2, 'a second change event');
    assert.deepEqual(changes[1]!.files, ['agents/haiku.json']);
    assert.equal(changes[1]!.cfg.agents.get('haiku')!.effort, 'low');
  });
});
