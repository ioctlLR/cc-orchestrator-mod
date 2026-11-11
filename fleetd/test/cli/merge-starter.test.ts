// The starter merge.json `fleet project add` drafts (src/cli/merge-starter.ts; owner, 2026-11-06). Every draft passes
// MergeSchema, since fleetd refuses one that does not.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { draftMerge, isSetCommand } from '../../src/cli/merge-starter.ts';
import { MergeSchema } from '../../src/config/schemas.ts';

function checkout(files: Record<string, string>): string {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-starter-'));
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(top, f)), { recursive: true });
    fs.writeFileSync(path.join(top, f), body);
  }
  return top;
}

const draft = (top: string, over: Partial<Parameters<typeof draftMerge>[0]> = {}) => {
  const m = draftMerge({ top, branch: 'work', forge: false, mergeName: 'projects/local/o/r.merge.json', ...over });
  assert.ok(MergeSchema.safeParse(m).success, `the draft fails MergeSchema: ${JSON.stringify(m)}`);
  return m;
};

describe('draftMerge', () => {
  it('a Capacitor app, local: npm and Gradle under android/, land build, the APK as output', () => {
    const top = checkout({
      'package.json': JSON.stringify({ scripts: { build: 'vite build', test: 'vitest' } }), 'package-lock.json': '{}', 'android/gradlew': '',
    });
    assert.deepEqual(draft(top), {
      target: 'work', unit_test: 'npm test', ecosystems: ['npm', 'gradle'], inputs: [], build_scripts: [], network_exceptions: [],
      land: 'build', build: 'npm run build && cd android && "$FLEET_GRADLE" --offline assembleDebug',
      gradle: { root: 'android', tasks: ['assembleDebug'] }, outputs: ['android/app/build/outputs/apk/debug/*.apk'], approval: 'report',
    });
  });

  it('nothing recognised, local: unit_test and build fail naming the file', () => {
    const m = draft(checkout({ 'README.md': 'x' }));
    assert.deepEqual(m.ecosystems, []);
    assert.match(String(m.unit_test), /exit 1$/);
    assert.match(String(m.build), /projects\/local\/o\/r\.merge\.json/);
  });

  it("a GitHub project: land pr, the remote's default branch, no placeholder build", () => {
    const m = draft(checkout({ 'Cargo.lock': '' }), { forge: true, defaultBranch: 'main' });
    assert.equal(m.land, 'pr');
    assert.equal(m.target, 'main');
    assert.equal(m.build, 'cargo build --offline');
    const bare = draft(checkout({}), { forge: true });
    assert.equal(bare.target, 'work', 'no known default branch: the checkout\'s');
    assert.equal('build' in bare, false);
  });

  it('a native Android app at the top: Gradle tests and build', () => {
    const m = draft(checkout({ gradlew: '' }));
    assert.equal(m.unit_test, '"$FLEET_GRADLE" --offline testDebugUnitTest');
    assert.deepEqual(m.outputs, ['app/build/outputs/apk/debug/*.apk']);
  });
});

describe('isSetCommand', () => {
  it('the starter placeholder, blank and absent are unset; a real command is set', () => {
    const m = draft(checkout({ 'README.md': '' }));
    assert.match(String(m.unit_test), /^echo 'no unit_test yet/);
    assert.equal(isSetCommand(m.unit_test), false);
    assert.equal(isSetCommand(m.build), false);
    assert.equal(isSetCommand(''), false);
    assert.equal(isSetCommand(undefined), false);
    assert.equal(isSetCommand('npm run build'), true);
  });
});
