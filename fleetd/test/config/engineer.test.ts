// Sub-item 3b (f), G469 (f) (STEP-3-PLAN §3 3b; STEP-2-PLAN §6 G469): `engineerOf` lived in three places with one
// contract; it moves to src/config/engineer.ts and the three callers import it, behaviour unchanged.
//
// Seam (new):
//   src/config/engineer.ts
//     /** The engineer account (§3 Accounts: `engineer: true`; who gets the owner's issues), if one is configured. */
//     export function engineerOf(cfg: FleetConfig): AccountName | undefined
//
// Rules pinned here [sources]:
//   F1 the first account with `engineer === true`, in the config's account order; undefined when none [the three
//      copies' shared contract: src/anthropic/down.ts, src/scheduler/loop.ts, src/socket/handlers/common.ts].
//   F2 those three files no longer define their own copy (no `function engineerOf`, no `const/let/var engineerOf`)
//      and take the name from config/engineer.ts (an import, or in common.ts possibly a re-export) (G469 (f):
//      "exists in three places; move it"). src/runners/forge.ts's engineerOf is a different contract (it throws with no
//      engineer; five runners and test-run.test.ts rely on that) and is not part of this move.
// The callers' own tests (down.test.ts, loop-anthropic.test.ts, the socket handler tests) stay as they are.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { engineerOf } from '../../src/config/engineer.ts';
import { loadConfig } from '../../src/config/load.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';

const SRC = path.resolve(import.meta.dirname, '../../src');

describe('F1: engineerOf', () => {
  it('the engineer account of the basic config; undefined with none', () => {
    const cfg = loadConfig(BASIC_CONFIG, loadDeps());
    assert.deepEqual(cfg.errors, [], 'harness: the basic config loads');
    assert.equal(engineerOf(cfg), 'owner');
    for (const a of cfg.accounts.values()) delete a.engineer;
    assert.equal(engineerOf(cfg), undefined);
    cfg.accounts.get('second')!.engineer = true;
    assert.equal(engineerOf(cfg), 'second');
  });
});

describe('F2: one copy', () => {
  for (const rel of ['anthropic/down.ts', 'scheduler/loop.ts', 'socket/handlers/common.ts']) {
    it(`${rel} defines no engineerOf of its own`, () => {
      const text = fs.readFileSync(path.join(SRC, rel), 'utf8');
      assert.doesNotMatch(text, /\bfunction\s+engineerOf\b|\b(const|let|var)\s+engineerOf\b/, 'no local definition');
      // A call `engineerOf(cfg)` is fine; the name must come from config/engineer.ts (an import or a re-export).
      assert.match(text, /(import|export)\s*(type\s*)?\{[^}]*\bengineerOf\b[^}]*\}\s*from\s*'[./]*config\/engineer\.ts'/,
        'engineerOf comes from config/engineer.ts');
    });
  }
});
