// Sub-item 3b: where the egress proxy's sockets live (STEP-2-PLAN §3 "3b", §2.5; orchestrator ruling on 3b's
// review). fleetd's sandboxes mask the config dir, `~/logins` and the socket dir (src/router/esa-config.ts
// `masked_paths`), and a bind inside a mask fails closed (test/sandbox/bwrap.test.ts), the proxy socket
// included. So the proxy's sockets must never sit inside a masked dir. Today `--state-dir X` puts the socket
// at X/run/fleetd.sock, so a `<state>/run` egress dir would sit inside the masked socket dir.
//
// Seam: `Paths.egressRun: string` from paths() in src/daemon/paths.ts (pure): the dir handed to EgressProxy as
// `runDir`, so its sockets are `<egressRun>/egress/<id>.sock` (3a). The exact value is the implementer's.
// (Ruling: `egress` stays the refused-log dir, plan §1 and G75; plan §1's `run` is this `egressRun`.)
//
// Pins, for the default layout and for --state-dir (with and without a --config-dir under the state dir):
//   - absolute and under stateDir (fleetd's own state, removed with it);
//   - neither it nor its `egress/` subdir is the socket dir, the config dir, `<home>/logins` or
//     `<state>/egress` (the refused-log dir, G75), or inside one;
//   - a socket for a 32-character sandbox id fits sun_path (≤107 bytes) with home /home/fleet.
// Not pinned: a --socket placed by hand inside the derived dir (an operator's choice, not a default).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { paths } from '../../src/daemon/paths.ts';
import { parseArgs } from '../../src/daemon/args.ts';

const HOME = '/home/fleet';

const within = (p: string, root: string) => p === root || p.startsWith(root + path.sep);

function check(argv: string[]): void {
  const a = parseArgs(argv, { home: HOME });
  if ('error' in a) assert.fail(a.error);
  const p = paths(a);
  const egressRun = (p as unknown as { egressRun: unknown }).egressRun;
  assert.equal(typeof egressRun, 'string', 'Paths.egressRun');
  const e = egressRun as string;
  assert.ok(path.isAbsolute(e) && e === path.resolve(e), `${e} is absolute and normalized`);
  assert.ok(within(e, p.stateDir) && e !== p.stateDir, `${e} is under the state dir ${p.stateDir}`);
  for (const dir of [e, path.join(e, 'egress')]) {
    for (const mask of [p.socketDir, p.configDir, path.join(HOME, 'logins'), path.join(p.stateDir, 'egress')]) {
      assert.ok(!within(dir, mask), `${dir} must not be ${mask} or inside it (argv ${argv.join(' ') || '(none)'})`);
    }
  }
  const sock = path.join(e, 'egress', `${'x'.repeat(32)}.sock`);
  assert.ok(Buffer.byteLength(sock) <= 107, `${sock} fits sun_path`);
}

describe('paths.egressRun is outside every mask', () => {
  it('with the default layout', () => check([]));
  it('with --state-dir, where the socket dir is <state>/run', () => check(['--state-dir', '/srv/st']));
  it('with --state-dir and a config dir under it', () => check(['--state-dir', '/srv/st', '--config-dir', '/srv/st/config']));
  it('with a socket elsewhere', () => check(['--state-dir', '/srv/st', '--socket', '/srv/sock/fleetd.sock']));
});
