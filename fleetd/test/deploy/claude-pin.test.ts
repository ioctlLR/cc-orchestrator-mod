// measuredClaude (deploy/cli.ts, 2026-11-15): the updater pruned the measured claude and `fleet deploy` failed.
//   P1 the live versions file present: it is used, and a copy is kept under ~/.local/share/fleet-pins/claude/.
//   P2 the live file gone: the kept copy is used.
//   P3 a kept copy is never overwritten.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { measuredClaude } from '../../src/deploy/cli.ts';
import { MEASURED_CLAUDE_VERSION } from '../../src/anthropic/version.ts';
import { tmpDir } from '../helpers/tmp.ts';

describe('measuredClaude', () => {
  it('P1–P3: uses the live file and keeps a copy; falls back to the copy once the live file is pruned', () => {
    const home = tmpDir('fleetd-claude-pin-');
    const live = path.join(home, '.local/share/claude/versions', MEASURED_CLAUDE_VERSION);
    const kept = path.join(home, '.local/share/fleet-pins/claude', MEASURED_CLAUDE_VERSION);
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.writeFileSync(live, 'v1');

    assert.equal(measuredClaude(home), live);
    assert.equal(fs.readFileSync(kept, 'utf8'), 'v1');
    assert.equal(fs.statSync(kept).mode & 0o777, 0o755);

    fs.writeFileSync(live, 'v2');
    measuredClaude(home);
    assert.equal(fs.readFileSync(kept, 'utf8'), 'v1', 'a kept copy is never overwritten');

    fs.rmSync(live);
    assert.equal(measuredClaude(home), kept);
  });

  it('neither present: the kept path, which the stage then refuses as not a file', () => {
    const home = tmpDir('fleetd-claude-pin-');
    assert.equal(measuredClaude(home), path.join(home, '.local/share/fleet-pins/claude', MEASURED_CLAUDE_VERSION));
  });
});
