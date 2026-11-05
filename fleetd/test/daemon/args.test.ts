// Item 1b: daemon flags (STEP-1-PLAN §1 "Daemon entry", G2, G9; DESIGN §8 "--state-dir so it
// never shares the production store").
//
// Seam: parseArgs(argv, env) in src/daemon/args.ts. `argv` is process.argv.slice(2); `env.home`
// is the running user's home (the function never reads process.env itself). Success returns
// Args { stateDir, configDir, socket, dev }; a bad command line returns { error, usage }.
// User-supplied paths are taken as given (no `~` expansion: the shell does it).

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseArgs } from '../../src/daemon/args.ts';
import { paths } from '../../src/daemon/paths.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { spawnTs, MAIN, waitExit, killAll, EXIT_USAGE, daemonDirs } from './fixtures/proc.ts';

afterEach(killAll);
after(killAll);

const env = { home: '/home/someone' };

type Parsed = ReturnType<typeof parseArgs>;
function ok(r: Parsed) {
  if ('error' in r) assert.fail(`expected Args, got error: ${r.error}`);
  return r;
}
function bad(r: Parsed) {
  if (!('error' in r)) assert.fail(`expected an error, got ${JSON.stringify(r)}`);
  return r;
}

describe('parseArgs', () => {
  it('defaults resolve under the given home, not the real one', () => {
    const a = ok(parseArgs([], env));
    assert.equal(a.stateDir, '/home/someone/.cache/fleet');
    assert.equal(a.configDir, '/home/someone/.config/fleet');
    assert.equal(a.socket, '/home/someone/run/fleetd.sock');
    assert.equal(a.dev, false);
  });

  it('--state-dir X moves the db, daemon lock, ESA state and (with no --socket) the socket under X', () => {
    const a = ok(parseArgs(['--state-dir', '/tmp/x'], env));
    assert.equal(a.stateDir, '/tmp/x');
    assert.equal(a.socket, '/tmp/x/run/fleetd.sock');
    assert.equal(a.configDir, '/home/someone/.config/fleet');
    const p = paths(a);
    assert.equal(p.db, '/tmp/x/fleetd.sqlite');
    assert.equal(p.lock, '/tmp/x/fleetd.lock');
    assert.equal(p.esaState, '/tmp/x/esa');
    assert.equal(p.socket, '/tmp/x/run/fleetd.sock');
  });

  it('--socket wins over the --state-dir default, in either order', () => {
    const a = ok(parseArgs(['--state-dir', '/tmp/x', '--socket', '/tmp/s/f.sock'], env));
    assert.equal(a.socket, '/tmp/s/f.sock');
    assert.equal(a.stateDir, '/tmp/x');
    const b = ok(parseArgs(['--socket', '/tmp/s/f.sock', '--state-dir', '/tmp/x'], env));
    assert.equal(b.socket, '/tmp/s/f.sock');
    assert.equal(b.stateDir, '/tmp/x');
  });

  it('--socket alone leaves the state dir at its default', () => {
    const a = ok(parseArgs(['--socket', '/tmp/s/f.sock'], env));
    assert.equal(a.socket, '/tmp/s/f.sock');
    assert.equal(a.stateDir, '/home/someone/.cache/fleet');
  });

  it('--config-dir moves the config dir and does not move the socket', () => {
    const a = ok(parseArgs(['--config-dir', '/tmp/c'], env));
    assert.equal(a.configDir, '/tmp/c');
    assert.equal(a.socket, '/home/someone/run/fleetd.sock');
    assert.equal(a.stateDir, '/home/someone/.cache/fleet');
  });

  it('--dev sets dev (G9)', () => {
    assert.equal(ok(parseArgs(['--dev'], env)).dev, true);
    assert.equal(ok(parseArgs(['--state-dir', '/tmp/x', '--dev'], env)).dev, true);
  });

  it('an unknown flag is an error naming the flag, with usage listing every flag', () => {
    const r = bad(parseArgs(['--state-dir', '/tmp/x', '--bogus'], env));
    assert.match(r.error, /--bogus/);
    for (const f of ['--state-dir', '--config-dir', '--socket', '--dev']) {
      assert.ok(r.usage.includes(f), `usage lacks ${f}:\n${r.usage}`);
    }
  });

  it('a flag missing its value is an error (simplest choice; the plan is silent)', () => {
    bad(parseArgs(['--state-dir'], env));
    bad(parseArgs(['--config-dir'], env));
    bad(parseArgs(['--socket'], env));
  });

  it('a positional argument is an error', () => {
    bad(parseArgs(['serve'], env));
  });
});

describe('fleetd main: bad command line', () => {
  it('an unknown flag exits 2 with usage on stderr and starts nothing', { timeout: 10_000 }, async () => {
    const root = tmpDir();
    const d = daemonDirs(root);
    const p = spawnTs(MAIN, ['--state-dir', d.state, '--config-dir', d.config, '--socket', d.socket, '--bogus']);
    const e = await waitExit(p);
    assert.equal(e.code, EXIT_USAGE, `stderr:\n${p.stderr()}`);
    assert.match(p.stderr(), /--bogus/);
    assert.match(p.stderr(), /--state-dir/);
    assert.equal(fs.existsSync(d.socket), false, 'no socket after a usage error');
  });
});

// 7a (STEP-7-PLAN §2.1, §3 7a; G537): `--pi-dir <dir>`, pi's managed install (ESA's pi.install_dir), parsed like
// --mod-dir. Absent, Args.piDir is undefined and ESA's default stands. A release's bin/fleetd puts its release flags
// before the caller's, so the last value of a flag wins (§1 "The shims").
describe('parseArgs --pi-dir (7a, G537)', () => {
  it('--pi-dir X sets piDir to X as given', () => {
    assert.equal(ok(parseArgs(['--pi-dir', '/opt/rel/pi/install'], env)).piDir, '/opt/rel/pi/install');
  });

  it('absent, piDir is undefined (ESA\'s default stands)', () => {
    assert.equal(ok(parseArgs([], env)).piDir, undefined);
  });

  it('the last value wins, so a flag given by hand after the release flags wins', () => {
    const release = ['--claude-bin', '/rel/bin/claude', '--mod-dir', '/rel/mod', '--pi-dir', '/rel/pi/install'];
    const a = ok(parseArgs([...release, '--pi-dir', '/by/hand', '--claude-bin', '/hand/claude', '--mod-dir', '/hand/mod'], env));
    assert.equal(a.piDir, '/by/hand');
    assert.equal(a.claudeBin, '/hand/claude');
    assert.equal(a.modDir, '/hand/mod');
    const b = ok(parseArgs([...release, '--dev'], env));
    assert.equal(b.piDir, '/rel/pi/install');
    assert.equal(b.dev, true);
  });

  it('--pi-dir with no value is an error; the usage lists --pi-dir', () => {
    const r = bad(parseArgs(['--pi-dir'], env));
    assert.match(r.error, /--pi-dir/);
    assert.ok(bad(parseArgs(['--bogus'], env)).usage.includes('--pi-dir'));
  });
});
