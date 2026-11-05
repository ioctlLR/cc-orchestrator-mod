// Sub-item 7a: fleetd's ESA engine config and engine (STEP-1-PLAN §0 "ESA exports", "new Engine",
// "Router key behaviour"; §2.7; §3 7a; DESIGN §2a, §8, §12 esa-profiles.json).
//
// Contract this file relies on, from ../../src/router/esa-config.ts:
//   buildEsaConfig(cfg: FleetConfig, paths: Paths): Config   ESA's Config, built through ESA's own
//       loadConfig({ userFile: <a path that does not exist>, overrides }), so it is validated by ESA and
//       throws ESA's own "external-subagents: ..." message for a bad profile.
//   makeEngine(cfg: FleetConfig, paths: Paths): Engine       new Engine({ config: buildEsaConfig(...),
//       project_config: false, requester: 'fleetd' }).
//
// Rules pinned here that DESIGN.md and the plan leave implicit:
//   - router.api_key_cmd is exactly `cat '<paths.routerKey>'` for a path with no single quote; any path is
//     POSIX single-quoted (a ' becomes '\''), so `/bin/sh -c` prints the file whatever the path holds
//     (space, quote, $, backtick).
//   - sandbox.masked_paths is exactly the set { paths.configDir, <os.homedir()>/logins, paths.socketDir },
//     absolute after ESA's ~ expansion; "~" is the running user's home (os.homedir(), i.e. $HOME).
//   - "covers" means equal to, or an ancestor of: no mask is, or contains, the state dir, the ESA state
//     dir, the worktrees or ~/projects.
//   - sandbox.enabled stays true (ESA's default): fleetd never turns the sandbox off.
//   - neither $HOME/.config/external-subagents/config.json nor $XDG_CONFIG_HOME's is read.
//   - makeEngine runs no key command and makes no request at construction (the key is read at the first
//     router call, §0), so a missing router.key does not stop the engine being made.
//   - deleting ESA_ROUTER_API_KEY is the daemon's startup step (lifecycle, 1b), not makeEngine's; the
//     key-from-file test performs that step itself, then builds the engine.

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, routerApiKey, RouterAuthError, type Config } from 'external-subagents/core';
import { FakeRouter } from '../../../node_modules/external-subagents/test/fake-router.ts';
import { buildEsaConfig, makeEngine } from '../../src/router/esa-config.ts';
import type { EsaProfile } from '../../src/config/types.ts';
import { makeConfig, makePaths, withEnv } from './fixtures.ts';
import { tmpDir } from '../helpers/tmp.ts';

const routers = new Set<FakeRouter>();
async function fakeRouter(apiKey?: string): Promise<FakeRouter> {
  const f = new FakeRouter();
  f.apiKey = apiKey;
  await f.start();
  routers.add(f);
  return f;
}
async function stopRouters(): Promise<void> {
  for (const f of routers) await f.stop();
  routers.clear();
}
afterEach(stopRouters);
after(stopRouters);

/** A temp HOME (and no XDG_CONFIG_HOME) around fn, so no test reads or expands into the real home. */
function inHome<T>(fn: (home: string) => T | Promise<T>, home = tmpDir('fleetd-home-')): Promise<T> {
  return withEnv({ HOME: home, XDG_CONFIG_HOME: undefined, ESA_ROUTER_API_KEY: undefined }, () => fn(home));
}

/** The layout under a test dir: state, config and socket dirs side by side. */
function testLayout(root: string) {
  return makePaths(path.join(root, 'state'), path.join(root, 'config'), path.join(root, 'run', 'fleetd.sock'));
}

/** The production layout under home (DESIGN §11a, §12): ~/.cache/fleet, ~/.config/fleet, ~/run/fleetd.sock. */
function homeLayout(home: string) {
  return makePaths(path.join(home, '.cache', 'fleet'), path.join(home, '.config', 'fleet'), path.join(home, 'run', 'fleetd.sock'));
}

function writeKey(file: string, key: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, key, { mode });
  fs.chmodSync(file, mode);
}

function covers(mask: string, p: string): boolean {
  return p === mask || p.startsWith(mask.endsWith('/') ? mask : mask + '/');
}

describe('buildEsaConfig', () => {
  it('router.url is endpoints.json base_url with a trailing /v1 (and slash) stripped', async () => {
    await inHome((home) => {
      const p = testLayout(home);
      const cases: [string, string][] = [
        ['http://127.0.0.1:11434/v1', 'http://127.0.0.1:11434'],
        ['http://127.0.0.1:11434', 'http://127.0.0.1:11434'],
        ['http://router.lan:8080/v1/', 'http://router.lan:8080'],
      ];
      for (const [base, want] of cases) {
        assert.equal(buildEsaConfig(makeConfig({ baseUrl: base }), p).router.url, want, `base_url ${base}`);
      }
    });
  });

  it("router.api_key_cmd is cat '<config>/router.key'", async () => {
    await inHome(() => {
      const p = makePaths('/srv/st', '/srv/cfg', '/srv/run/fleetd.sock');
      assert.equal(buildEsaConfig(makeConfig(), p).router.api_key_cmd, "cat '/srv/cfg/router.key'");
    });
  });

  it('api_key_cmd is shell-quoted: a config dir with a space, a quote, $ and a backtick still yields the key', async () => {
    await inHome((home) => {
      const configDir = path.join(home, "it's a cfg $HOME `id`");
      const p = makePaths(path.join(home, 'state'), configDir, path.join(home, 'run', 'fleetd.sock'));
      const key = 'sk-quoted-path-key-91c2';
      writeKey(p.routerKey, key + '\n');
      const esa = buildEsaConfig(makeConfig(), p);
      const cmd = esa.router.api_key_cmd;
      assert.ok(cmd, 'api_key_cmd is set');
      assert.equal(cmd, `cat '${p.routerKey.replaceAll("'", "'\\''")}'`);
      const out = execFileSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.equal(out.trim(), key, 'the command printed the key file');
      // ESA's own consumer, with an empty environment so ESA_ROUTER_API_KEY cannot win.
      assert.deepEqual(routerApiKey(esa, {}), { key, source: 'router.api_key_cmd' });
    });
  });

  it('state_dir is <state>/esa', async () => {
    await inHome((home) => {
      const p = testLayout(home);
      assert.equal(buildEsaConfig(makeConfig(), p).state_dir, p.esaState);
    });
  });

  it('profiles are esa-profiles.json, exactly', async () => {
    await inHome((home) => {
      const p = testLayout(home);
      const cfg = makeConfig();
      assert.deepEqual(buildEsaConfig(cfg, p).profiles, cfg.esaProfiles);
      const one: Record<string, EsaProfile> = { solo: { model: 'm-1', kinds: ['research'], thinking: 'low' } };
      assert.deepEqual(buildEsaConfig(makeConfig({ esaProfiles: one }), p).profiles, one);
    });
  });

  for (const [name, layout] of [['a test layout', testLayout], ['the production layout under ~', homeLayout]] as const) {
    it(`sandbox.masked_paths is [config dir, ~/logins, socket dir] and covers no state, worktree or ~/projects (${name})`, async () => {
      await inHome((home) => {
        const p = layout(home);
        const masks = buildEsaConfig(makeConfig(), p).sandbox.masked_paths;
        const want = [p.configDir, path.join(os.homedir(), 'logins'), p.socketDir];
        assert.deepEqual([...masks].sort(), [...want].sort());
        const protectedPaths = [p.stateDir, p.esaState, p.worktrees, p.tasks, path.join(os.homedir(), 'projects')];
        for (const m of masks) {
          for (const q of protectedPaths) assert.ok(!covers(m, q), `mask ${m} covers ${q}`);
        }
      });
    });
  }

  it('questions.timeout_s is null (never times out)', async () => {
    await inHome((home) => {
      assert.equal(buildEsaConfig(makeConfig(), testLayout(home)).questions.timeout_s, null);
    });
  });

  it("pi.extra_extensions is [] even when ESA's default extension exists under HOME", async () => {
    await inHome((home) => {
      // ESA's default names ~/src/pi-context-nudge/extensions/context-nudge.ts and keeps it if it exists.
      const ext = path.join(home, 'src', 'pi-context-nudge', 'extensions', 'context-nudge.ts');
      fs.mkdirSync(path.dirname(ext), { recursive: true });
      fs.writeFileSync(ext, '// stand-in\n');
      assert.deepEqual(buildEsaConfig(makeConfig(), testLayout(home)).pi.extra_extensions, []);
    });
  });

  it('the sandbox stays enabled', async () => {
    await inHome((home) => {
      assert.equal(buildEsaConfig(makeConfig(), testLayout(home)).sandbox.enabled, true);
    });
  });

  const POISON = {
    router: { url: 'http://poison.invalid:1', lease_ttl_s: 1, api_key_cmd: 'echo poison-key' },
    state_dir: '/poison/state',
    pi: { bin: '/poison/pi', extra_extensions: ['/poison/ext.ts'] },
    sandbox: { bwrap: '/poison/bwrap', enabled: false, ro_binds: ['/poison/ro'], masked_paths: ['/poison/mask'] },
    profiles: { poisoned: { model: 'poison-model' } },
    defaults: { max_sessions: 99, on_busy: 'swap' },
    questions: { max_questions: 77, timeout_s: 5 },
  };

  function assertClean(esa: Config): void {
    const text = JSON.stringify(esa);
    assert.ok(!/poison/i.test(text), `poisoned user config leaked into the engine config: ${text}`);
    assert.notEqual(esa.router.lease_ttl_s, 1);
    assert.notEqual(esa.defaults.max_sessions, 99);
    assert.notEqual(esa.defaults.on_busy, 'swap');
    assert.notEqual(esa.questions.max_questions, 77);
    assert.equal(esa.sandbox.enabled, true);
  }

  it('~/.config/external-subagents/config.json is not read (poisoned HOME)', async () => {
    await inHome((home) => {
      const file = path.join(home, '.config', 'external-subagents', 'config.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(POISON));
      // Positive control: ESA's own default load does read it from here.
      const control = loadConfig();
      assert.ok(control.profiles.poisoned, 'control: ESA loadConfig() reads the poisoned file');
      assert.equal(control.router.lease_ttl_s, 1);
      assertClean(buildEsaConfig(makeConfig(), testLayout(home)));
    });
  });

  it('$XDG_CONFIG_HOME/external-subagents/config.json is not read either', async () => {
    await inHome(async (home) => {
      const xdg = path.join(home, 'xdg');
      const file = path.join(xdg, 'external-subagents', 'config.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(POISON));
      await withEnv({ XDG_CONFIG_HOME: xdg }, () => {
        const control = loadConfig();
        assert.ok(control.profiles.poisoned, 'control: ESA loadConfig() reads the XDG file');
        assertClean(buildEsaConfig(makeConfig(), testLayout(home)));
      });
    });
  });

  it("an invalid profile throws ESA's validation message", async () => {
    await inHome((home) => {
      const p = testLayout(home);
      const bad: [Record<string, any>, RegExp][] = [
        [{ broken: { model: 'm', thinking: 'ultra' } }, /external-subagents: profile broken: thinking must be one of/],
        [{ broken: { kinds: ['code'] } }, /external-subagents: profile broken needs a model/],
        [{ 'has space': { model: 'm' } }, /external-subagents: profile name "has space"/],
        [{ broken: { model: 'm', kinds: ['chat'] } }, /external-subagents: profile broken: kinds must be/],
        [{ broken: { model: 'm', sampling: { model: 'other' } } }, /external-subagents: profile broken: sampling may not set/],
      ];
      for (const [profiles, re] of bad) {
        assert.throws(() => buildEsaConfig(makeConfig({ esaProfiles: profiles as any }), p), re, JSON.stringify(profiles));
      }
    });
  });
});

describe('makeEngine', () => {
  it("engine.cfg is buildEsaConfig's config", async () => {
    await inHome((home) => {
      const p = testLayout(home);
      const cfg = makeConfig();
      assert.deepEqual(makeEngine(cfg, p).cfg, buildEsaConfig(cfg, p));
    });
  });

  it("project_config is false: a repo's .esa/config.json is not merged into a job's config", async () => {
    await inHome(async (home) => {
      const p = testLayout(home);
      const engine = makeEngine(makeConfig(), p);
      const repo = path.join(home, 'some-repo');
      fs.mkdirSync(path.join(repo, '.esa'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.esa', 'config.json'), JSON.stringify({ profiles: { 'from-repo': { model: 'repo-model' } } }));
      const forRepo = await engine.configFor(repo);
      assert.equal(forRepo.profiles['from-repo'], undefined, "the repo's profile was merged in");
      assert.equal(forRepo, engine.cfg);
    });
  });

  it("requester is 'fleetd': its leases are labelled fleetd/...", async () => {
    await inHome(async (home) => {
      const f = await fakeRouter('sk-lease-label');
      const p = testLayout(home);
      writeKey(p.routerKey, 'sk-lease-label\n');
      const engine = makeEngine(makeConfig({ baseUrl: f.url + '/v1' }), p);
      const lease = engine.sharedLease('local-a');
      await lease.pin();
      try {
        const holders = f.acquireRequests.map((r) => r.body.holder as string);
        assert.equal(holders.length, 1);
        assert.match(holders[0]!, /^fleetd\//, `holder ${holders[0]}`);
      } finally {
        lease.unpin();
        for (let i = 0; i < 100 && f.leases.size > 0; i++) await new Promise((r) => setTimeout(r, 10));
        await engine.shutdown();
      }
      assert.equal(f.leases.size, 0, 'lease released');
    });
  });

  it('the constructor makes no request and runs no key command (router.key absent)', async () => {
    await inHome(async (home) => {
      const f = await fakeRouter('sk-no-request');
      const p = testLayout(home);
      assert.equal(fs.existsSync(p.routerKey), false);
      const engine = makeEngine(makeConfig({ baseUrl: f.url }), p);
      assert.ok(engine.router, 'engine.router exists');
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(f.credentials, [], 'a request reached the router');
      await engine.shutdown();
    });
  });
});

describe('the router key comes from the file, not the environment (§2a, §12)', () => {
  it('after the startup step, GET /router through engine.router carries Bearer <file key>', async () => {
    const fileKey = 'sk-from-the-file-5e1a';
    const home = tmpDir('fleetd-home-');
    await withEnv({ HOME: home, XDG_CONFIG_HOME: undefined, ESA_ROUTER_API_KEY: 'wrong' }, async () => {
      const f = await fakeRouter(fileKey);
      const p = testLayout(home);
      writeKey(p.routerKey, fileKey + '\n');
      // fleetd's startup step (STEP-1-PLAN §1 "Startup order", tested in 1b), before the engine exists.
      delete process.env.ESA_ROUTER_API_KEY;
      const engine = makeEngine(makeConfig({ baseUrl: f.url + '/v1' }), p);
      const st = await engine.router.status();
      assert.ok(st && typeof st === 'object');
      const onRouter = f.credentials.filter((c) => c.path === '/router');
      assert.ok(onRouter.length >= 1, 'GET /router reached the router');
      for (const c of onRouter) assert.equal(c.authorization, `Bearer ${fileKey}`);
      assert.ok(!f.credentials.some((c) => c.authorization?.includes('wrong')), 'the env key was sent');
      // Reading the key put nothing back into the environment.
      assert.equal(process.env.ESA_ROUTER_API_KEY, undefined);
      for (const [k, v] of Object.entries(process.env)) assert.ok(!v?.includes(fileKey), `process.env.${k} holds the key`);
      await engine.shutdown();
    });
  });

  it("(ESA's rule, why the step exists) with ESA_ROUTER_API_KEY left set, the env key wins and is refused", async () => {
    const fileKey = 'sk-from-the-file-77b0';
    const home = tmpDir('fleetd-home-');
    await withEnv({ HOME: home, XDG_CONFIG_HOME: undefined, ESA_ROUTER_API_KEY: 'wrong' }, async () => {
      const f = await fakeRouter(fileKey);
      const p = testLayout(home);
      writeKey(p.routerKey, fileKey + '\n');
      const engine = makeEngine(makeConfig({ baseUrl: f.url }), p);
      await assert.rejects(engine.router.status(), (e) => e instanceof RouterAuthError);
      assert.equal(f.credentials.find((c) => c.path === '/router')?.authorization, 'Bearer wrong');
      await engine.shutdown();
    });
  });
});

// 7a (STEP-7-PLAN §0 "How ESA finds pi, fd and rg", §2.1, §3 7a; G537): with paths.piInstall, buildEsaConfig sets
// pi.install_dir to it (ESA's resolvePi then reads <install_dir>/current-version, and hostTool looks in
// <dirname(install_dir)>/bin first) and keeps extra_extensions [] and context_files false; absent, ESA's default
// (~/.pi/agent/install, ~ expanded) stands. Nothing else in the config differs between the two.
describe('pi.install_dir from paths.piInstall (7a, G537)', () => {
  it('given, pi.install_dir is paths.piInstall; extra_extensions and context_files are kept', async () => {
    await inHome((home) => {
      const esa = buildEsaConfig(makeConfig(), { ...testLayout(home), piInstall: '/opt/rel/pi/install' });
      assert.equal(esa.pi.install_dir, '/opt/rel/pi/install');
      assert.deepEqual(esa.pi.extra_extensions, []);
      assert.equal((esa.pi as { context_files?: unknown }).context_files, false);
    });
  });

  it("absent, ESA's default stands (control: ESA's own default under the same HOME)", async () => {
    await inHome((home) => {
      const esaDefault = loadConfig({ userFile: '/proc/self/no-such-file.json' }).pi.install_dir;
      assert.equal(esaDefault, path.join(home, '.pi', 'agent', 'install'));
      assert.equal(buildEsaConfig(makeConfig(), testLayout(home)).pi.install_dir, esaDefault);
    });
  });

  it('nothing but pi.install_dir changes', async () => {
    await inHome((home) => {
      const without = buildEsaConfig(makeConfig(), testLayout(home)) as unknown as { pi: Record<string, unknown> };
      const withPi = buildEsaConfig(makeConfig(), { ...testLayout(home), piInstall: '/opt/rel/pi/install' }) as unknown as { pi: Record<string, unknown> };
      delete without.pi.install_dir;
      delete withPi.pi.install_dir;
      assert.deepEqual(withPi, without);
    });
  });
});
