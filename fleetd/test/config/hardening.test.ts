// Sub-item 2b, review round 2: no link followed and no file content in an error message; the template
// validator keeps last-good on a reload; the watcher's max wait and a config dir that does not exist yet.
// 7g (STEP-7-PLAN §3 7g, §6 G544; FLEET-USER-2026-10-19 "Hardening worth doing under any option", first
// bullet; DESIGN §6 "the sandbox's $HOME is a tmpfs of only the declared toolchain dirs"; review-7g rulings
// G567 and G568): an agent type's home_binds path is refused at load when it would expose a secret, with the
// reason naming the place. After the existing normalization (a leading ~/ dropped, empty and . segments
// ignored, .. refused), refused: .ssh .gnupg .config .claude .pi .aws .kube .docker run logins projects
// .cache/fleet .local/share/fleet .claude.json .local/share/keyrings .vault-token .yarnrc.yml .gitconfig,
// each with its descendants and its ancestors (.local, .cache, .local/share); exactly .cargo and exactly
// .local/share/uv (uv's credentials store; .local/share/uv/python loads); any path whose last segment is
// credentials, credentials.toml, .npmrc, .netrc, .git-credentials or .pypirc, whatever writable says. G567:
// with writable: true, also the toolchain places .local/bin, .local/lib, .cargo/bin, .rustup and
// .local/share/uv/python, each with its descendants and its ancestors; read-only they load. Every config.example agent type and every fixture still loads.
// The one list lives in src/config/home-places.ts (homePlaceRefusal(rel, { writable })), which homeBindPath,
// tools.ts's toolBinds, the EsaBackend's launch check and bwrap.ts's validate all import.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, loadSnapshot } from '../../src/config/load.ts';
import { parseFile } from '../../src/config/schemas.ts';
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

// ---- 7g: home_binds that would expose a secret (G544) ----

describe('home_binds: credential places are refused at load, naming the place (G544)', () => {
  const implementer = (): any => basicJson('agents/implementer.json');
  const parseBinds = (binds: unknown[]): ReturnType<typeof parseFile> =>
    parseFile('agents', JSON.stringify({ ...implementer(), home_binds: binds }));

  // [path as written, the place the reason must name]
  const REFUSED: [string, string][] = [
    ...['.ssh', '.gnupg', '.config', '.claude', '.pi', '.aws', '.kube', '.docker', 'run', 'logins', 'projects',
      '.cache/fleet', '.local/share/fleet'].flatMap((pl): [string, string][] => [[pl, pl], [`~/${pl}`, pl]]),
    // descendants
    ['.ssh/id_ed25519', '.ssh'], ['~/.ssh/config', '.ssh'], ['.config/gh', '.config'], ['~/.config/gh/hosts.yml', '.config'],
    ['.config/fleet', '.config'], ['.claude/.credentials.json', '.claude'], ['.aws/config', '.aws'], ['.kube/config', '.kube'],
    ['.docker/config.json', '.docker'], ['.gnupg/private-keys-v1.d', '.gnupg'], ['.pi/agent', '.pi'], ['run/fleetd.sock', 'run'],
    ['logins/owner', 'logins'], ['projects/local', 'projects'], ['.cache/fleet/pkg', '.cache/fleet'],
    ['.local/share/fleet/current', '.local/share/fleet'],
    // ancestors of a place
    ['.local', '.local'], ['~/.local', '.local'], ['.cache', '.cache'], ['.local/share', '.local/share'],
    // exactly .cargo
    ['.cargo', '.cargo'], ['~/.cargo', '.cargo'],
    // a credentials file anywhere, by its last segment
    ['.cargo/credentials.toml', 'credentials.toml'], ['~/.cargo/credentials', 'credentials'], ['.npmrc', '.npmrc'],
    ['~/.npmrc', '.npmrc'], ['tools/.npmrc', '.npmrc'], ['.netrc', '.netrc'], ['foo/bar/.netrc', '.netrc'],
    ['.git-credentials', '.git-credentials'], ['.pypirc', '.pypirc'], ['x/credentials', 'credentials'],
    // normalization does not evade it
    ['~/./.ssh', '.ssh'], ['.ssh/', '.ssh'], ['~/.ssh//', '.ssh'], ['./.ssh', '.ssh'], ['.ssh/.', '.ssh'],
    ['.local/./share/fleet', '.local/share/fleet'], ['.//.config', '.config'], ['~//.config', '.config'], ['.cargo/', '.cargo'], ['~/.cargo/.', '.cargo'],
    ['.npmrc/', '.npmrc'],
    // G568
    ['.local/share/uv', '.local/share/uv'], ['~/.local/share/uv/', '.local/share/uv'], ['.claude.json', '.claude.json'],
    ['~/.claude.json', '.claude.json'], ['.local/share/keyrings', '.local/share/keyrings'],
    ['.local/share/keyrings/login.keyring', '.local/share/keyrings'], ['.vault-token', '.vault-token'],
    ['~/.vault-token', '.vault-token'], ['.yarnrc.yml', '.yarnrc.yml'], ['~/.yarnrc.yml', '.yarnrc.yml'],
    ['.gitconfig', '.gitconfig'], ['~/.gitconfig', '.gitconfig'],
    // review-7g impl try 1 (nit): .claude.json's backups, and more credential places
    ['.claude.json.bak', '.claude.json'], ['~/.claude.json.backup', '.claude.json'], ['.cargo/config.toml', '.cargo/config.toml'],
    ['.password-store', '.password-store'], ['~/.password-store/x.gpg', '.password-store'], ['.m2/settings.xml', '.m2/settings.xml'],
    ['.m2', '.m2'], ['.gradle/gradle.properties', '.gradle/gradle.properties'], ['.gradle', '.gradle'],
    ['.terraform.d', '.terraform.d'], ['~/.terraform.d/credentials.tfrc.json', '.terraform.d'],
  ];

  for (const [p, place] of REFUSED) {
    it(`refuses ${JSON.stringify(p)}, naming ${place}`, () => {
      for (const writable of [undefined, false, true]) {
        const r = parseBinds([{ path: p, ...(writable === undefined ? {} : { writable }) }]);
        assert.equal(r.ok, false, `${p} writable=${writable} loaded`);
        if (!r.ok) assert.ok(r.message.includes(place), `the reason names ${place}: ${r.message}`);
      }
    });
  }

  // G567: writable over a toolchain place, [path, place]; each loads read-only (control, in the same test).
  const WRITABLE_REFUSED: [string, string][] = [
    ['.local/bin', '.local/bin'], ['~/.local/bin', '.local/bin'], ['.local/lib', '.local/lib'],
    ['.local/lib/node_modules', '.local/lib'], ['~/.local/lib/node_modules/npm', '.local/lib'], ['.cargo/bin', '.cargo/bin'],
    ['~/.cargo/bin', '.cargo/bin'], ['.rustup', '.rustup'], ['~/.rustup', '.rustup'],
    ['.local/share/uv/python', '.local/share/uv/python'], ['~/.local/share/uv/python/', '.local/share/uv/python'],
    ['~/.rustup/toolchains', '.rustup'], ['~/.cargo/bin/x', '.cargo/bin'],
    ['~/.local/share/uv/python/cpython-3.12', '.local/share/uv/python'], ['.local/bin/sub', '.local/bin'],
  ];
  for (const [p, place] of WRITABLE_REFUSED) {
    it(`refuses ${JSON.stringify(p)} writable, naming ${place}; loads it read-only (G567)`, () => {
      const r = parseBinds([{ path: p, writable: true }]);
      assert.equal(r.ok, false, `${p} writable loaded`);
      if (!r.ok) assert.ok(r.message.includes(place), `the reason names ${place}: ${r.message}`);
      for (const ro of [{ path: p }, { path: p, writable: false }]) {
        const c = parseBinds([ro]);
        assert.equal(c.ok, true, c.ok ? '' : c.message);
      }
    });
  }

  it('writable stays allowed where nothing refuses it (G567 control)', () => {
    for (const p of ['.cache/uv', '~/.cache/pip', '.npm', 'go/pkg']) {
      const r = parseBinds([{ path: p, writable: true }]);
      assert.equal(r.ok, true, `${p}: ${r.ok ? '' : r.message}`);
    }
  });

  it('one refused bind among good ones refuses the file', () => {
    const r = parseBinds([{ path: '.cache/uv' }, { path: '~/.cargo/bin' }, { path: '~/.ssh' }]);
    assert.equal(r.ok, false);
  });

  // Each beside a refused one: a prefix, a sibling, or under .cargo but not .cargo itself.
  const LOADS = ['~/.cargo/bin', '.cargo/bin', '.cargo/registry', '~/.rustup', '.rustup/toolchains', '.cache/uv', '.cache/pip',
    '.local/bin', '.local/lib/node_modules/npm', '.local/share/uv/python', '.local/share/uv/tools', '.local/state', '.npm', 'my.npmrc',
    '.npmrc.d/x', 'credentials.d', '.sshx', '.ssh-old', '.configs', '.cachefleet', '.local/share/fleetish', 'runs', 'project',
    '.cargo-home', 'go/bin', '.m2/repository', '.gradle/caches', '.gitconfig.d/x', '.local/share/keyrings-old', '.yarnrc', '.vault'];
  for (const p of LOADS) {
    it(`loads ${JSON.stringify(p)}`, () => {
      const r = parseBinds([{ path: p }, { path: p.replace(/^~\//, ''), writable: false }]);
      assert.equal(r.ok, true, r.ok ? '' : r.message);
    });
  }

  it('at load: the type is absent, one schema error on its file names the place, nothing else breaks', () => {
    const dir = copyBasic(tmpDir(), { agents: { implementer: { ...implementer(), home_binds: [{ path: '~/.config/gh' }] } } });
    const cfg = loadConfig(dir, loadDeps());
    const errs = errorsFor(cfg, 'agents/implementer.json');
    assert.equal(errs.length, 1, JSON.stringify(cfg.errors));
    assert.equal(errs[0]!.kind, 'schema');
    assert.ok(errs[0]!.message.includes('.config'), errs[0]!.message);
    assert.equal(cfg.agents.has('implementer'), false);
    assert.equal(cfg.agents.size, 7);
    // control: the same tree with a good bind loads the type
    const good = copyBasic(tmpDir(), { agents: { implementer: { ...implementer(), home_binds: [{ path: '~/.cargo/bin' }] } } });
    assert.equal(loadConfig(good, loadDeps()).agents.has('implementer'), true);
  });

  it('a claude-backed type (model) with home_binds is refused: its line never reads them (review-7g impl try 1)', () => {
    const r = parseFile('agents', JSON.stringify({ ...basicJson('agents/judge.json'), home_binds: [{ path: '.cache/uv' }] }));
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /home_binds/);
    assert.equal(parseFile('agents', JSON.stringify(basicJson('agents/judge.json'))).ok, true, 'control: without home_binds it loads');
  });

  it('every config.example agent type and every fixture agent type still loads', () => {
    const repo = join(import.meta.dirname, '..', '..', '..');
    const dirs = [join(repo, 'config.example', 'agents'),
      ...['config/basic', 'config/stack', 'policy'].map((d) => join(import.meta.dirname, '..', 'fixtures', d, 'agents'))];
    let withBinds = 0;
    for (const d of dirs) {
      for (const f of readdirSync(d).filter((n) => n.endsWith('.json'))) {
        const text = readFileSync(join(d, f), 'utf8');
        if (JSON.parse(text).home_binds !== undefined) withBinds++;
        const r = parseFile('agents', text);
        assert.equal(r.ok, true, `${d}/${f}: ${r.ok ? '' : r.message}`);
      }
    }
    assert.ok(withBinds >= 4, `control: the fixtures exercise home_binds (${withBinds})`);
  });
});

describe('home_binds under or over a writable one are refused at load, any type (review-7g impl try 1)', () => {
  const withBinds = (name: string, binds: unknown[]): any => ({ ...basicJson(`agents/${name}.json`), home_binds: binds });
  const load = (agents: Record<string, unknown>): FleetConfig => loadConfig(copyBasic(tmpDir(), { agents: agents as any }), loadDeps());

  it("a type's bind under another type's writable bind: that type is refused (a ref error naming both), the writer loads", () => {
    const cfg = load({ 'test-writer': withBinds('test-writer', [{ path: '.npm', writable: true }]),
      implementer: withBinds('implementer', [{ path: '~/.npm/_cacache' }]) });
    const errs = errorsFor(cfg, 'agents/implementer.json');
    assert.equal(errs.length, 1, JSON.stringify(cfg.errors));
    assert.equal(errs[0]!.kind, 'ref');
    assert.ok(errs[0]!.message.includes('test-writer') && errs[0]!.message.includes('.npm'), errs[0]!.message);
    assert.equal(cfg.agents.has('implementer'), false);
    assert.equal(cfg.agents.has('test-writer'), true);
  });

  it("a bind over another type's writable bind is refused too", () => {
    const cfg = load({ 'test-writer': withBinds('test-writer', [{ path: '.npm/_cacache', writable: true }]),
      implementer: withBinds('implementer', [{ path: '.npm' }]) });
    assert.equal(cfg.agents.has('implementer'), false);
    assert.equal(cfg.agents.has('test-writer'), true);
  });

  it("one type's own binds: a read-only one over its writable one refuses the type", () => {
    const cfg = load({ implementer: withBinds('implementer', [{ path: '.npm/_cacache', writable: true }, { path: '.npm' }]) });
    assert.equal(errorsFor(cfg, 'agents/implementer.json').length, 1, JSON.stringify(cfg.errors));
    assert.equal(cfg.agents.has('implementer'), false);
  });

  it('control: the same writable path in two types, and siblings, load', () => {
    const cfg = load({ 'test-writer': withBinds('test-writer', [{ path: '.cache/uv', writable: true }]),
      implementer: withBinds('implementer', [{ path: '~/.cache/uv', writable: true }, { path: '.cache/pip', writable: true }, { path: '~/.cargo/bin' }]) });
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.agents.has('implementer') && cfg.agents.has('test-writer'), true);
  });
});
