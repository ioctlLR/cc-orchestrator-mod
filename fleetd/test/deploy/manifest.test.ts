// 7c: a release's manifest and its version string (STEP-7-PLAN §2.2 "src/deploy/manifest.ts", §3 7c "manifest";
// G532, G535). The rows on RELEASE.json as `stageRelease` writes it are in stage.test.ts.
//
// Seam (new module; an implementer builds it from this header):
//   src/deploy/manifest.ts
//     export interface ReleaseManifest {            // RELEASE.json, written at a release's root (§2.2)
//       version: string; commit: string; esa_commit: string; claude: string; pi: string;
//       fd: string; rg: string; node: string; node_abi: string; schema_version: number; staged_at: string;
//     }
//     export function releaseVersion(commit: string, at: Date): string;
//       `${yyyymmdd of `at` in UTC}-${commit.slice(0, 12)}`; throws on a commit that is not 40 lowercase hex
//       (the version names a directory in fleet's home and must be exactly one commit, G532).
//   root package.json: config.pi_version "1.5.0" beside config.esa_commit (§1, G535).
//
// Rules pinned:
//   - releaseVersion('c68d760a1b2c…', 2026-11-05) = '20261105-c68d760a1b2c' [§3 7c manifest; G532].
//   - the date is UTC, not local: 2026-11-05T23:30-06:00 is the 6th [G532 "<UTC yyyymmdd>"].
//   - a commit that is not 40 hex is refused [G532: a release is exactly one commit].
//   - the root package.json pins pi 1.5.0 (what §0 measured, the owner's managed install) and keeps the ESA pin
//     [§1 package.json; §0 "claude and pi are relocatable"; G535].
//
// Fails today: src/deploy/manifest.ts does not exist; package.json has no config.pi_version.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { releaseVersion } from '../../src/deploy/manifest.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const C = 'c68d760a1b2c3d4e5f60718293a4b5c6d7e8f901';

describe('releaseVersion (G532)', () => {
  it('is <UTC yyyymmdd>-<first 12 hex of the commit>', () => {
    assert.equal(releaseVersion(C, new Date('2026-11-05T12:00:00Z')), '20261105-c68d760a1b2c');
  });

  it('takes the UTC date: 23:30 at -06:00 on the 5th is the 6th', () => {
    assert.equal(releaseVersion(C, new Date('2026-11-05T23:30:00-06:00')), '20261106-c68d760a1b2c');
    assert.equal(releaseVersion(C, new Date('2026-01-02T00:00:00Z')), '20260102-c68d760a1b2c', 'month and day zero-padded');
  });

  it('refuses a commit that is not 40 lowercase hex', () => {
    for (const bad of ['', 'c68d760a1b2c', C.toUpperCase(), `${C}0`, `../${C.slice(3)}`, 'HEAD']) {
      assert.throws(() => releaseVersion(bad, new Date('2026-11-05T12:00:00Z')), `accepted ${JSON.stringify(bad)}`);
    }
  });
});

describe('the root package.json pins (G535)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { config?: Record<string, unknown> };

  it('config.pi_version is "1.5.0"', () => {
    assert.equal(pkg.config?.pi_version, '1.5.0');
  });

  it('config.esa_commit is still a 40-hex commit', () => {
    assert.match(String(pkg.config?.esa_commit), /^[0-9a-f]{40}$/);
  });
});
