// 7e: the systemd user unit `systemd/fleetd.service` at the repo root (STEP-7-PLAN.md §2.5, §3 7e).
// The seam is the file itself: no module, so until the file exists every test here fails on
// reading it. `fleet deploy` ships it inside the release (`<release>/systemd/fleetd.service`, 7c)
// and the owner installs it by hand (O7.4); nothing here installs, enables or starts a unit.
//
// Rules pinned here:
//   - the file parses as INI with exactly the sections and keys of §2.5, each once, and the values
//     §2.5 gives (G539's numbers; the owner may change a number, and then this table with it)
//     [STEP-7-PLAN §2.5, G539].
//   - no `KillMode` line: left default (`control-group`), so every agent, bubblewrap children
//     included, dies with fleetd [DESIGN §16 step 7; STEP-7-PLAN §0 systemd and cgroups].
//   - `MemoryMax`, `CPUQuota` and `TasksMax` are present: they cap the whole fleet [DESIGN §2b Service].
//   - `ExecStart` is `%h/.local/share/fleet/current/bin/fleetd` with no arguments: the shim adds the
//     release flags (7a) [STEP-7-PLAN §3 7e].
//   - `WantedBy=default.target`: with linger, `fleet`'s manager starts at boot and the unit with it
//     [DESIGN §2b Service].
//   - `systemd-analyze --user verify` on a copy whose `%h/.local/share/fleet/current` points at a temp
//     release with an executable stub `bin/fleetd` exits 0 and prints no stderr line naming the
//     copy. Its exit code is 0 on an invalid value, so the test filters stderr and proves its own
//     filter with a `MemoryMax=banana` mutant; a mutant whose `ExecStart` is missing exits non-zero
//     [STEP-7-PLAN §0 systemd-analyze, §3 7e].
//
// Measured 2026-11-05 (systemd 259) while writing this file: verify names the unit either by the
// copy's path (`<path>:9: Invalid memory limit 'banana'`) or by its unit name alone
// (`fleetd.service: Command … is not executable`), so the filter matches both; and without
// XDG_RUNTIME_DIR the user manager cannot start (`Failed to initialize manager`, exit 1), so the
// verify tests skip with that reason as they do when `systemd-analyze` is absent (G556).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';

const UNIT = path.resolve(import.meta.dirname, '..', '..', '..', 'systemd', 'fleetd.service');
const RELEASE_PREFIX = '%h/.local/share/fleet/current';

// §2.5, G539. `Description` is pinned by presence only.
const EXPECTED: Record<string, Record<string, string | null>> = {
  Unit: { Description: null },
  Service: {
    Type: 'simple',
    ExecStart: `${RELEASE_PREFIX}/bin/fleetd`,
    Environment: 'PATH=/usr/bin:/bin',
    UMask: '0027',
    MemoryMax: '24G',
    CPUQuota: '1600%',
    TasksMax: '4096',
    Restart: 'on-failure',
    RestartSec: '10s',
    RestartPreventExitStatus: '2 75 78',
    TimeoutStopSec: '90s',
  },
  Install: { WantedBy: 'default.target' },
};

type Ini = Map<string, { key: string; value: string }[]>;

// systemd's unit syntax as the unit uses it: sections, `key=value`, `#`/`;` comments, no continuations.
function parseUnit(text: string): Ini {
  const ini: Ini = new Map();
  let section: string | null = null;
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    assert.ok(!line.endsWith('\\'), `line ${i + 1}: no continuation lines`);
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) {
      section = head[1]!;
      assert.ok(!ini.has(section), `section [${section}] appears once`);
      ini.set(section, []);
      continue;
    }
    const eq = line.indexOf('=');
    assert.ok(section !== null && eq > 0, `line ${i + 1} is key=value inside a section: ${raw}`);
    ini.get(section)!.push({ key: line.slice(0, eq).trim(), value: line.slice(eq + 1).trim() });
  }
  return ini;
}

describe('systemd/fleetd.service: contents (§2.5)', () => {
  const text = (): string => readFileSync(UNIT, 'utf8');

  it('has exactly the sections and keys of §2.5, each once, with its values', () => {
    const ini = parseUnit(text());
    assert.deepEqual([...ini.keys()].sort(), Object.keys(EXPECTED).sort());
    for (const [section, keys] of Object.entries(EXPECTED)) {
      const entries = ini.get(section)!;
      assert.deepEqual(entries.map((e) => e.key).sort(), Object.keys(keys).sort(), `[${section}] keys`);
      for (const [key, want] of Object.entries(keys)) {
        const got = entries.find((e) => e.key === key)!.value;
        if (want === null) assert.ok(got.length > 0, `[${section}] ${key} is not empty`);
        else assert.equal(got, want, `[${section}] ${key}`);
      }
    }
  });

  it('has no KillMode anywhere, so every agent dies with fleetd (DESIGN §16 step 7)', () => {
    assert.doesNotMatch(text(), /^\s*KillMode\s*=/m);
  });

  it('ExecStart is the release shim with no arguments (7a adds the flags)', () => {
    const exec = parseUnit(text()).get('Service')!.filter((e) => e.key === 'ExecStart');
    assert.equal(exec.length, 1);
    assert.equal(exec[0]!.value, `${RELEASE_PREFIX}/bin/fleetd`);
    assert.doesNotMatch(exec[0]!.value, /\s/, 'no arguments');
  });
});

// --- systemd-analyze --user verify ---------------------------------------------------------

function verifySkip(): string | false {
  const probe = spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' });
  if (probe.error) return `systemd-analyze absent (${(probe.error as NodeJS.ErrnoException).code})`;
  if (!process.env.XDG_RUNTIME_DIR) return 'XDG_RUNTIME_DIR unset: the user manager cannot initialise (G556)';
  return false;
}
const skip = verifySkip();

// A copy of the unit in its own temp dir, named fleetd.service, with the release prefix pointed
// at a temp release holding an executable stub `bin/fleetd`; `edit` makes a mutant.
function stagedCopy(edit: (unit: string) => string = (u) => u): string {
  const dir = tmpDir('fleetd-unit-');
  const release = path.join(dir, 'release');
  mkdirSync(path.join(release, 'bin'), { recursive: true });
  const stub = path.join(release, 'bin', 'fleetd');
  writeFileSync(stub, '#!/bin/sh\nexit 0\n');
  chmodSync(stub, 0o755);
  const unit = readFileSync(UNIT, 'utf8');
  assert.ok(unit.includes(RELEASE_PREFIX), 'the unit names the release prefix');
  const copy = path.join(dir, 'unit', 'fleetd.service');
  mkdirSync(path.dirname(copy));
  writeFileSync(copy, edit(unit.split(RELEASE_PREFIX).join(release)));
  return copy;
}

function verify(copy: string): { status: number | null; ownLines: string[]; stderr: string } {
  const r = spawnSync('systemd-analyze', ['--user', 'verify', copy], { encoding: 'utf8', env: process.env });
  const name = path.basename(copy);
  // Lines name the copy by path (`<copy>:9: …`) or by unit name (`fleetd.service: …`); other
  // units' warnings (spice-vdagent.service:23 on this host) are not ours.
  const ownLines = r.stderr
    .split('\n')
    .filter((l) => l.includes(copy) || l.startsWith(`${name}:`));
  return { status: r.status, ownLines, stderr: r.stderr };
}

describe('systemd/fleetd.service: systemd-analyze --user verify', { skip }, () => {
  it('the staged copy verifies: exit 0, no stderr line naming it', { skip }, () => {
    const r = verify(stagedCopy());
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.ownLines, [], r.stderr);
  });

  it('control: MemoryMax=banana prints a line naming the copy (the filter sees it), though exit is 0', { skip }, () => {
    const r = verify(stagedCopy((u) => {
      assert.match(u, /^MemoryMax=.*$/m);
      return u.replace(/^MemoryMax=.*$/m, 'MemoryMax=banana');
    }));
    assert.ok(r.ownLines.some((l) => /banana/.test(l)), r.stderr);
  });

  it('control: ExecStart at a missing file exits non-zero, naming the unit', { skip }, () => {
    const copy = stagedCopy((u) => u.replace(/^ExecStart=.*$/m, (l) => l.replace(/bin\/fleetd$/, 'bin/absent')));
    assert.match(readFileSync(copy, 'utf8'), /^ExecStart=.*bin\/absent$/m, 'the mutant took');
    const r = verify(copy);
    assert.notEqual(r.status, 0, r.stderr);
    assert.ok(r.ownLines.some((l) => /not executable/.test(l)), r.stderr);
  });
});
